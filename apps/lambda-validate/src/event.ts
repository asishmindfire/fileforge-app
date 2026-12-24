import { z } from 'zod';

/**
 * The part of the S3 "Object Created" EventBridge event we use (6.1).
 * The full shape is in the event captured in step 4.0; see the test fixture in process.test.ts.
 */
export const S3ObjectCreatedDetailSchema = z.object({
  bucket: z.object({ name: z.string().min(1) }),
  object: z.object({
    key: z.string().min(1),
    size: z.number().int().nonnegative().optional(),
  }),
});
export type S3ObjectCreatedDetail = z.infer<typeof S3ObjectCreatedDetailSchema>;

/**
 * S3 URL-encodes object keys in events: "my photo.png" arrives as "my+photo.png".
 * '+' means space, so replace it before decoding the %XX parts (6.2).
 */
export function decodeS3Key(key: string): string {
  return decodeURIComponent(key.replace(/\+/g, ' '));
}
