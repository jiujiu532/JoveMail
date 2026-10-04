import type { RemoteFamily, RemoteRefreshJob, RemoteRefreshJobStatus } from './types';
import { REFRESH_JOB_ACTIVE_STATUSES, REFRESH_JOB_STOPPABLE_STATUSES } from './types';

/** Backend stop endpoint only accepts jobs currently in `running`. */
export function isRefreshJobStoppable(status: RemoteRefreshJobStatus | undefined | null): boolean {
  if (!status) return false;
  return REFRESH_JOB_STOPPABLE_STATUSES.has(status);
}

export function isRefreshJobActive(status: RemoteRefreshJobStatus | undefined | null): boolean {
  if (!status) return false;
  return REFRESH_JOB_ACTIVE_STATUSES.has(status);
}

/**
 * Defense-in-depth: list is already family-scoped on the server.
 * Still drop mismatched/empty family rows so a wrong-family response
 * cannot pollute TanStack cache for the active console.
 */
export function filterRefreshJobsByFamily(
  jobs: RemoteRefreshJob[] | null | undefined,
  family: RemoteFamily
): RemoteRefreshJob[] {
  if (!Array.isArray(jobs)) return [];
  return jobs.filter((job) => {
    const jobFamily = (job.family || '').trim().toLowerCase();
    if (!jobFamily) return false;
    return jobFamily === family;
  });
}

/** Reject a single job detail if it does not match the requested family. */
export function assertRefreshJobFamily(
  job: RemoteRefreshJob | null | undefined,
  family: RemoteFamily
): RemoteRefreshJob | null {
  if (!job) return null;
  const jobFamily = (job.family || '').trim().toLowerCase();
  if (!jobFamily || jobFamily !== family) return null;
  return job;
}

export function refreshJobProgress(job: Pick<RemoteRefreshJob, 'total' | 'succeeded' | 'failed'>): {
  done: number;
  total: number;
  percent: number;
} {
  const total = Math.max(0, Number(job.total) || 0);
  const done = Math.max(0, (Number(job.succeeded) || 0) + (Number(job.failed) || 0));
  if (total <= 0) return { done, total, percent: 0 };
  return { done: Math.min(done, total), total, percent: Math.min(100, Math.round((done / total) * 100)) };
}

export type RefreshJobStatusLabels = {
  pending: string;
  running: string;
  completed: string;
  stopped: string;
  failed: string;
  unknown: string;
};

export type RefreshLogStatusLabels = {
  success: string;
  error: string;
  reauthorization_required: string;
  degraded: string;
  skipped: string;
};

export function refreshJobStatusLabel(
  status: RemoteRefreshJobStatus | undefined | null,
  labels: RefreshJobStatusLabels
): string {
  switch (status) {
    case 'pending':
      return labels.pending;
    case 'running':
      return labels.running;
    case 'completed':
      return labels.completed;
    case 'stopped':
      return labels.stopped;
    case 'failed':
      return labels.failed;
    default:
      return status ? String(status) : labels.unknown;
  }
}

export function refreshLogStatusLabel(
  status: string | undefined | null,
  labels: RefreshLogStatusLabels
): string {
  switch (status) {
    case 'success':
      return labels.success;
    case 'error':
      return labels.error;
    case 'reauthorization_required':
      return labels.reauthorization_required;
    case 'degraded':
      return labels.degraded;
    case 'skipped':
      return labels.skipped;
    default:
      return status ? String(status) : '—';
  }
}
