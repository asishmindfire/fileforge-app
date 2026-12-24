// 8.3 Polling: every 3 s while any job is pending/processing, every 15 s otherwise.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, type Job } from './api';

const FAST_MS = 3_000;
const SLOW_MS = 15_000;

export interface JobsState {
  jobs: Job[];
  /** True until the first answer (success or error). */
  loading: boolean;
  /** Message of the last failed refresh; cleared by the next successful one. */
  error: string | null;
  refresh: () => Promise<void>;
}

const isActive = (job: Job) => job.status === 'pending' || job.status === 'processing';

export function useJobs(): JobsState {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);

  const refresh = useCallback(async () => {
    if (inFlight.current) return; // a slow request must not pile up behind the timer
    inFlight.current = true;
    try {
      const page = await api.listJobs();
      setJobs(page.items);
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load jobs');
    } finally {
      inFlight.current = false;
      setLoading(false);
    }
  }, []);

  const anyActive = jobs.some(isActive);

  useEffect(() => {
    const tick = () => {
      if (!document.hidden) void refresh(); // no polling in a background tab
    };
    tick();
    const timer = window.setInterval(tick, anyActive ? FAST_MS : SLOW_MS);
    // Cleanup: the old timer stops when the speed changes or the component unmounts.
    return () => window.clearInterval(timer);
  }, [anyActive, refresh]);

  return { jobs, loading, error, refresh };
}
