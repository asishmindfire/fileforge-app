// 8.2 Upload: pick or drop files -> check -> POST /api/jobs -> PUT the bytes straight to S3.
import { useRef, useState, type DragEvent } from 'react';
import { api, ApiError, uploadToS3 } from '../api';
import { ACCEPT, checkFile, contentTypeOf, formatBytes, MAX_UPLOAD_BYTES } from '../files';
import { useToast } from '../toasts';

interface Upload {
  id: number;
  name: string;
  size: number;
  progress: number; // 0..1
  state: 'creating' | 'uploading' | 'done' | 'error';
  message?: string;
}

let nextId = 1;

export function UploadPanel({ onUploaded }: { onUploaded: () => void }) {
  const toast = useToast();
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [uploads, setUploads] = useState<Upload[]>([]);

  const update = (id: number, patch: Partial<Upload>) =>
    setUploads((all) => all.map((u) => (u.id === id ? { ...u, ...patch } : u)));

  async function upload(file: File) {
    const problem = checkFile(file);
    if (problem) {
      toast.show(problem, 'error');
      return;
    }

    const id = nextId++;
    const entry: Upload = { id, name: file.name, size: file.size, progress: 0, state: 'creating' };
    setUploads((all) => [entry, ...all].slice(0, 8)); // keep the last 8
    const contentType = contentTypeOf(file);

    try {
      // 1. Ask the API for a job and a presigned URL (only name, type and size are sent).
      const job = await api.createJob({ fileName: file.name, contentType, size: file.size });
      update(id, { state: 'uploading' });
      onUploaded(); // the job appears as "pending" right away

      // 2. Send the bytes straight to S3.
      await uploadToS3(job.uploadUrl, file, contentType, (progress) => update(id, { progress }));
      update(id, { state: 'done', progress: 1 });
      toast.show(`${file.name} uploaded`, 'success');
      onUploaded();
    } catch (err) {
      const message = err instanceof ApiError ? err.message : 'Upload failed';
      update(id, { state: 'error', message });
      toast.show(`${file.name}: ${message}`, 'error');
    }
  }

  function uploadAll(files: FileList | null) {
    if (!files) return;
    for (const file of Array.from(files)) void upload(file);
  }

  function onDrop(event: DragEvent) {
    event.preventDefault(); // otherwise the browser opens the file
    setDragging(false);
    uploadAll(event.dataTransfer.files);
  }

  return (
    <section className="card" aria-labelledby="upload-title">
      <h2 id="upload-title">Upload</h2>

      <div
        className={`dropzone${dragging ? ' dropzone-active' : ''}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
      >
        <p>
          Drop files here, or{' '}
          <button type="button" className="link-button" onClick={() => input.current?.click()}>
            choose files
          </button>
        </p>
        <p className="muted">PNG, JPEG or PDF, up to {formatBytes(MAX_UPLOAD_BYTES)}</p>
        <input
          ref={input}
          type="file"
          multiple
          accept={ACCEPT}
          hidden
          onChange={(e) => {
            uploadAll(e.target.files);
            e.target.value = ''; // allow picking the same file again
          }}
        />
      </div>

      {uploads.length > 0 && (
        <ul className="uploads">
          {uploads.map((u) => (
            <li key={u.id} className={`upload upload-${u.state}`}>
              <div className="upload-row">
                <span className="upload-name" title={u.name}>
                  {u.name}
                </span>
                <span className="muted">
                  {u.state === 'creating' && 'Preparing…'}
                  {u.state === 'uploading' && `${Math.round(u.progress * 100)}%`}
                  {u.state === 'done' && 'Uploaded'}
                  {u.state === 'error' && 'Failed'}
                </span>
              </div>
              <progress max={1} value={u.progress} aria-label={`Upload progress for ${u.name}`} />
              {u.message && <p className="error-text">{u.message}</p>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
