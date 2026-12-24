// 8.3 Jobs table + 8.4 actions (Download when completed, Retry when failed).
import { Fragment, useState } from 'react';
import { api, ApiError, type Job, type JobStatus } from '../api';
import { useToast } from '../toasts';
import { JobDetail } from './JobDetail';

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

/** "2 minutes ago". The exact time is in the cell's tooltip. */
function timeAgo(iso: string): string {
  const seconds = Math.round((new Date(iso).getTime() - Date.now()) / 1000);
  const steps: [Intl.RelativeTimeFormatUnit, number][] = [
    ['day', 86_400],
    ['hour', 3_600],
    ['minute', 60],
  ];
  for (const [unit, size] of steps) {
    if (Math.abs(seconds) >= size) return relative.format(Math.round(seconds / size), unit);
  }
  return relative.format(seconds, 'second');
}

const STATUS_LABEL: Record<JobStatus, string> = {
  pending: 'Pending',
  processing: 'Processing',
  completed: 'Completed',
  failed: 'Failed',
};

function StatusBadge({ status }: { status: JobStatus }) {
  return <span className={`badge badge-${status}`}>{STATUS_LABEL[status]}</span>;
}

interface Props {
  jobs: Job[];
  loading: boolean;
  error: string | null;
  onChanged: () => void;
}

export function JobsTable({ jobs, loading, error, onChanged }: Props) {
  const toast = useToast();
  const [openId, setOpenId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  async function download(job: Job) {
    setBusyId(job.jobId);
    try {
      const { url } = await api.downloadUrl(job.jobId);
      window.location.assign(url); // presigned GET with "attachment": the browser saves the file
    } catch (err) {
      toast.show(err instanceof ApiError ? err.message : 'Download failed', 'error');
    } finally {
      setBusyId(null);
    }
  }

  async function retry(job: Job) {
    setBusyId(job.jobId);
    try {
      await api.retryJob(job.jobId);
      toast.show(`Retrying ${job.fileName}`, 'info');
      onChanged();
    } catch (err) {
      toast.show(err instanceof ApiError ? err.message : 'Retry failed', 'error');
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="card" aria-labelledby="jobs-title">
      <div className="card-header">
        <h2 id="jobs-title">Jobs</h2>
        <button type="button" className="button-secondary" onClick={onChanged}>
          Refresh
        </button>
      </div>

      {/* 8.6 loading / error / empty states */}
      {error && (
        <p className="banner banner-error" role="alert">
          {error} — retrying automatically.
        </p>
      )}
      {loading && jobs.length === 0 && <p className="muted">Loading jobs…</p>}
      {!loading && !error && jobs.length === 0 && (
        <p className="empty">No jobs yet. Upload a PNG, JPEG or PDF to start.</p>
      )}

      {jobs.length > 0 && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">File</th>
                <th scope="col">Kind</th>
                <th scope="col">Status</th>
                <th scope="col">Created</th>
                <th scope="col">Attempt</th>
                <th scope="col">Error</th>
                <th scope="col">
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {jobs.map((job) => {
                const open = openId === job.jobId;
                return (
                  <Fragment key={job.jobId}>
                    <tr className={open ? 'row-open' : undefined}>
                      <td>
                        <button
                          type="button"
                          className="link-button file-name"
                          aria-expanded={open}
                          title={job.fileName}
                          onClick={() => setOpenId(open ? null : job.jobId)}
                        >
                          {job.fileName}
                        </button>
                      </td>
                      <td>{job.kind === 'image' ? 'Image' : 'PDF'}</td>
                      <td>
                        <StatusBadge status={job.status} />
                      </td>
                      <td title={new Date(job.createdAt).toLocaleString()}>{timeAgo(job.createdAt)}</td>
                      <td>{job.attempt}</td>
                      <td className="error-cell" title={job.error}>
                        {job.errorCode ?? ''}
                      </td>
                      <td className="actions">
                        {job.status === 'completed' && (
                          <button
                            type="button"
                            disabled={busyId === job.jobId}
                            onClick={() => void download(job)}
                          >
                            Download
                          </button>
                        )}
                        {job.status === 'failed' && (
                          <button
                            type="button"
                            disabled={busyId === job.jobId}
                            onClick={() => void retry(job)}
                          >
                            Retry
                          </button>
                        )}
                      </td>
                    </tr>
                    {open && (
                      <tr className="detail-row-wrap">
                        <td colSpan={7}>
                          <JobDetail job={job} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
