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

export function refreshJobStatusLabel(status: RemoteRefreshJobStatus | undefined | null): string {
  switch (status) {
    case 'pending':
      return '排队中';
    case 'running':
      return '运行中';
    case 'completed':
      return '已完成';
    case 'stopped':
      return '已停止';
    case 'failed':
      return '失败';
    default:
      return status ? String(status) : '未知';
  }
}

export function refreshLogStatusLabel(status: string | undefined | null): string {
  switch (status) {
    case 'success':
      return '成功';
    case 'error':
      return '错误';
    case 'reauthorization_required':
      return '需重新授权';
    case 'degraded':
      return '降级';
    case 'skipped':
      return '跳过';
    default:
      return status ? String(status) : '—';
  }
}
