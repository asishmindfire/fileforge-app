// 8.5 Job detail: what processing found (image size, or PDF page count and metadata).
import type { Job } from '../api';
import { formatBytes } from '../files';

function formatDate(iso: string | undefined): string {
  return iso ? new Date(iso).toLocaleString() : '—';
}

export function JobDetail({ job }: { job: Job }) {
  const result = job.result;
  const rows: [string, string][] = [];

  if (result?.kind === 'image') {
    rows.push(
      ['Original size', `${result.width} × ${result.height} px`],
      ['Format', result.format.toUpperCase()],
      ['Thumbnail', `${result.thumbnailWidth} × ${result.thumbnailHeight} px`],
    );
  } else if (result?.kind === 'pdf') {
    rows.push(['Pages', String(result.pageCount)]);
    const fields: [string, string | undefined][] = [
      ['Title', result.title],
      ['Author', result.author],
      ['Subject', result.subject],
      ['Creator', result.creator],
      ['Producer', result.producer],
      ['Created', result.creationDate && formatDate(result.creationDate)],
      ['Modified', result.modificationDate && formatDate(result.modificationDate)],
    ];
    for (const [label, value] of fields) if (value) rows.push([label, value]);
  }

  rows.push(
    ['File size', formatBytes(job.size)],
    ['Type', job.contentType],
    ['Started', formatDate(job.startedAt)],
    ['Finished', formatDate(job.completedAt)],
    ['Job ID', job.jobId],
  );

  return (
    <div className="detail">
      {!result && job.status !== 'failed' && (
        <p className="muted">Results appear here when processing finishes.</p>
      )}
      {job.status === 'failed' && job.error && (
        <p className="error-text">
          {job.errorCode}: {job.error}
        </p>
      )}
      <dl>
        {rows.map(([label, value]) => (
          <div key={label} className="detail-row">
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
