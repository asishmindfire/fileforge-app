import { z } from 'zod';

/** Every status a job can have. Allowed changes between them are in status.ts. */
export const JOB_STATUSES = ['pending', 'processing', 'completed', 'failed'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/** What kind of processing a file gets: thumbnail for images, metadata for PDFs. */
export const FILE_KINDS = ['image', 'pdf'] as const;
export type FileKind = (typeof FILE_KINDS)[number];

/** Machine-readable reasons a job failed. Shown on the dashboard and searchable in logs. */
export const JOB_ERROR_CODES = [
  'INVALID_FILE_TYPE', // magic bytes don't match the declared type (Lambda)
  'FILE_TOO_LARGE', // larger than MAX_UPLOAD_BYTES (Lambda)
  'EMPTY_FILE', // 0 bytes (Lambda)
  'PROCESSING_FAILED', // sharp / pdf-lib could not process it after all retries (worker)
] as const;
export type JobErrorCode = (typeof JOB_ERROR_CODES)[number];

/** Output of processing an image. */
export interface ImageResult {
  kind: 'image';
  width: number;
  height: number;
  format: string;
  thumbnailWidth: number;
  thumbnailHeight: number;
}

/** Output of processing a PDF. Metadata fields are optional because many PDFs don't set them. */
export interface PdfResult {
  kind: 'pdf';
  pageCount: number;
  title?: string;
  author?: string;
  subject?: string;
  creator?: string;
  producer?: string;
  creationDate?: string;
  modificationDate?: string;
}

export type JobResult = ImageResult | PdfResult;

/** A job as stored in DynamoDB (without the table's key attributes) and returned by the API. */
export interface Job {
  jobId: string;
  fileName: string;
  contentType: string;
  size: number;
  kind: FileKind;
  uploadKey: string;
  outputKey?: string;
  status: JobStatus;
  /** Starts at 1; increases by 1 on each user retry. */
  attempt: number;
  /** SQS ApproximateReceiveCount of the last delivery, for diagnosis. */
  receiveCount?: number;
  result?: JobResult;
  error?: string;
  errorCode?: JobErrorCode;
  createdAt: string;
  queuedAt?: string;
  startedAt?: string;
  completedAt?: string;
  updatedAt: string;
  /** Epoch seconds. DynamoDB TTL deletes the row after this time (matches the S3 lifecycle). */
  expiresAt: number;
}

/**
 * The SQS message sent by the Lambda (and by the API on retry) and read by the worker.
 * It's a zod schema because the worker must check messages at runtime: SQS can't guarantee the shape.
 */
export const JobMessageSchema = z.object({
  jobId: z.uuid(),
  bucket: z.string().min(1),
  key: z.string().min(1),
  kind: z.enum(FILE_KINDS),
  attempt: z.number().int().positive(),
});
export type JobMessage = z.infer<typeof JobMessageSchema>;
