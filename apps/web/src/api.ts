// Every call the dashboard makes. API calls use the relative /api (8.1): same origin locally
// (Vite proxy) and on AWS (CloudFront), so no CORS. Only the PUT to S3 is cross-origin.
// `import type` = types only; nothing from @fileforge/shared ends up in the browser bundle.
import type { Job } from '@fileforge/shared';

export type { Job, JobStatus, ImageResult, PdfResult } from '@fileforge/shared';

/** An error from the API ({ error: { code, message } }, Appendix B), from S3, or from the network. */
export class ApiError extends Error {
  override name = 'ApiError';
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

interface ErrorBody {
  error?: { code?: string; message?: string };
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      ...init,
      headers: {
        Accept: 'application/json',
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      },
    });
  } catch {
    throw new ApiError(0, 'NETWORK_ERROR', 'Cannot reach the API. Is it running?');
  }

  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = undefined; // for example the Vite proxy's plain-text error when the API is down
  }

  if (!res.ok) {
    const error = (data as ErrorBody | undefined)?.error;
    throw new ApiError(
      res.status,
      error?.code ?? `HTTP_${res.status}`,
      error?.message ?? (res.status >= 500 ? 'The API is not responding' : `Request failed (${res.status})`),
    );
  }
  return data as T;
}

export interface CreatedJob {
  jobId: string;
  uploadUrl: string;
  key: string;
  expiresIn: number;
}

export interface JobsPage {
  items: Job[];
  nextCursor?: string;
}

export const api = {
  createJob: (file: { fileName: string; contentType: string; size: number }) =>
    request<CreatedJob>('/jobs', { method: 'POST', body: JSON.stringify(file) }),

  listJobs: (limit = 50) => request<JobsPage>(`/jobs?limit=${limit}`),

  downloadUrl: (jobId: string) => request<{ url: string }>(`/jobs/${encodeURIComponent(jobId)}/download`),

  retryJob: (jobId: string) => request<Job>(`/jobs/${encodeURIComponent(jobId)}/retry`, { method: 'POST' }),
};

/** S3 explains errors in XML: <Error><Code>SignatureDoesNotMatch</Code><Message>...</Message></Error> */
function s3ErrorCode(xml: string): string | undefined {
  return /<Code>([^<]+)<\/Code>/.exec(xml)?.[1];
}

/**
 * 8.2 PUTs the file straight to S3 with the presigned URL: the bytes never go through the API.
 * XMLHttpRequest instead of fetch, because only XHR reports upload progress.
 * Content-Type must be exactly the type the URL was signed for, or S3 rejects it.
 */
export function uploadToS3(
  url: string,
  file: File,
  contentType: string,
  onProgress: (fraction: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.setRequestHeader('Content-Type', contentType);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(event.loaded / event.total);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress(1);
        resolve();
        return;
      }
      const code = s3ErrorCode(xhr.responseText) ?? `HTTP_${xhr.status}`;
      const message =
        code === 'AccessDenied' && xhr.responseText.includes('expired')
          ? 'The upload link expired. Try again.'
          : `Upload rejected by storage (${code})`;
      reject(new ApiError(xhr.status, code, message));
    };
    // The browser hides the reason for network errors; most often it's CORS (see the Console tab).
    xhr.onerror = () =>
      reject(new ApiError(0, 'UPLOAD_FAILED', 'Upload failed (network or CORS). See the browser console.'));
    xhr.send(file);
  });
}
