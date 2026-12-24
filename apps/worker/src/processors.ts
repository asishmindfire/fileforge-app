// The actual file processing (7.2 step 5). Pure functions: bytes in, output + result out.
// No AWS here, so they're tested directly against test-fixtures/.
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import type { ImageResult, PdfResult } from '@fileforge/shared';

/** Thumbnails are at most this wide. Smaller images are not enlarged. */
export const THUMBNAIL_WIDTH = 256;

export interface ProcessorOutput<R> {
  /** What is written to outputs/<jobId>/... */
  body: Buffer;
  contentType: string;
  /** Stored on the job and shown on the dashboard. */
  result: R;
}

/** Image -> PNG thumbnail, plus the original's size and format. Throws if sharp can't read it. */
export async function processImage(input: Buffer): Promise<ProcessorOutput<ImageResult>> {
  const metadata = await sharp(input).metadata();
  const { data, info } = await sharp(input)
    .rotate() // apply the EXIF orientation, so phone photos aren't sideways
    .resize({ width: THUMBNAIL_WIDTH, withoutEnlargement: true })
    .png()
    .toBuffer({ resolveWithObject: true });

  return {
    body: data,
    contentType: 'image/png',
    result: {
      kind: 'image',
      width: metadata.width ?? 0,
      height: metadata.height ?? 0,
      format: metadata.format ?? 'unknown',
      thumbnailWidth: info.width,
      thumbnailHeight: info.height,
    },
  };
}

/** PDF -> metadata.json with the page count and the document info. Throws for unreadable PDFs. */
export async function processPdf(input: Buffer): Promise<ProcessorOutput<PdfResult>> {
  // updateMetadata: false = read the file as it is (pdf-lib would otherwise set its own producer/dates).
  const doc = await PDFDocument.load(input, { updateMetadata: false });
  const pageCount = doc.getPageCount();
  if (pageCount === 0) throw new Error('PDF has no pages');

  // Optional fields are left out when the PDF doesn't set them.
  const optional = {
    title: doc.getTitle(),
    author: doc.getAuthor(),
    subject: doc.getSubject(),
    creator: doc.getCreator(),
    producer: doc.getProducer(),
    creationDate: doc.getCreationDate()?.toISOString(),
    modificationDate: doc.getModificationDate()?.toISOString(),
  };
  const result: PdfResult = {
    kind: 'pdf',
    pageCount,
    ...Object.fromEntries(Object.entries(optional).filter(([, value]) => value !== undefined)),
  };

  return {
    body: Buffer.from(`${JSON.stringify(result, null, 2)}\n`),
    contentType: 'application/json',
    result,
  };
}
