/**
 * Generates the test fixtures in test-fixtures/ and checks each one behaves as the tests expect.
 * Run with: npm run fixtures
 *
 *   sample.png  800x600 PNG             -> valid image, thumbnail expected
 *   sample.jpg  1200x800 JPEG           -> valid image, thumbnail expected
 *   sample.pdf  3-page PDF with metadata -> valid PDF, pageCount = 3
 *   broken.pdf  valid %PDF- header, garbage body -> passes Lambda magic-byte check, fails in the worker (DLQ test)
 *   fake.png    plain text named .png    -> rejected by the Lambda (INVALID_FILE_TYPE)
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'test-fixtures');

function gradient(width: number, height: number): Buffer {
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      data[i] = Math.round((x / width) * 255);
      data[i + 1] = Math.round((y / height) * 255);
      data[i + 2] = 160;
    }
  }
  return data;
}

async function makeImage(width: number, height: number, format: 'png' | 'jpeg'): Promise<Buffer> {
  const img = sharp(gradient(width, height), { raw: { width, height, channels: 3 } });
  return format === 'png' ? img.png().toBuffer() : img.jpeg({ quality: 85 }).toBuffer();
}

async function makePdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.setTitle('FileForge sample');
  doc.setAuthor('FileForge test suite');
  doc.setSubject('Fixture for PDF metadata extraction');
  doc.setCreator('scripts/generate-fixtures.ts');
  doc.setProducer('pdf-lib');
  doc.setCreationDate(new Date('2026-01-01T00:00:00Z'));
  doc.setModificationDate(new Date('2026-01-02T00:00:00Z'));
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let n = 1; n <= 3; n++) {
    const page = doc.addPage([595, 842]); // A4
    page.drawText(`FileForge sample - page ${n} of 3`, {
      x: 50,
      y: 780,
      size: 18,
      font,
      color: rgb(0.1, 0.2, 0.5),
    });
  }
  return Buffer.from(await doc.save());
}

function makeBrokenPdf(): Buffer {
  // Starts with the PDF magic bytes so the Lambda accepts it; the rest is random bytes.
  return Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(4096)]);
}

async function assertPdfFails(buf: Buffer): Promise<void> {
  try {
    const doc = await PDFDocument.load(buf, { updateMetadata: false });
    const pages = doc.getPageCount();
    if (pages > 0) throw new Error(`broken.pdf unexpectedly parsed with ${pages} pages`);
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('broken.pdf unexpectedly')) throw err;
    return; // expected: pdf-lib cannot read it
  }
  // Parsed with 0 pages: the worker treats "no pages" as a processing failure too.
}

async function main(): Promise<void> {
  await mkdir(outDir, { recursive: true });

  const files: Record<string, Buffer> = {
    'sample.png': await makeImage(800, 600, 'png'),
    'sample.jpg': await makeImage(1200, 800, 'jpeg'),
    'sample.pdf': await makePdf(),
    'broken.pdf': makeBrokenPdf(),
    'fake.png': Buffer.from('This is a plain text file pretending to be a PNG.\n'),
  };

  // Self-checks so the fixtures always mean what the tests assume.
  const pngMeta = await sharp(files['sample.png']).metadata();
  const jpgMeta = await sharp(files['sample.jpg']).metadata();
  if (pngMeta.format !== 'png' || jpgMeta.format !== 'jpeg')
    throw new Error('image fixtures have wrong format');
  const pdf = await PDFDocument.load(files['sample.pdf']!);
  if (pdf.getPageCount() !== 3) throw new Error('sample.pdf should have 3 pages');
  await assertPdfFails(files['broken.pdf']!);

  for (const [name, buf] of Object.entries(files)) {
    await writeFile(path.join(outDir, name), buf);
    console.log(`wrote test-fixtures/${name} (${buf.length} bytes)`);
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
