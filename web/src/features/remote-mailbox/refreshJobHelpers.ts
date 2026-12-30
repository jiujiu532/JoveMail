import type { RemoteFamily, RemoteRefreshJob, RemoteRefreshJobStatus } from './types';
import { REFRESH_JOB_ACTIVE_STATUSES, REFRESH_JOB_STOPPABLE_STATUSES } from './types';

/** 后端停止接口接受排队中（queued/waiting_worker/pending）和运行中（running）任务；若已请求停止则不可重复提交。 */
export function isRefreshJobStoppable(
  statusOrJob:
    | RemoteRefreshJobStatus
    | Pick<RemoteRefreshJob, 'status' | 'stop_requested'>
    | undefined
    | null
): boolean {
  if (!statusOrJob) return false;
  if (typeof statusOrJob === 'object') {
    if (statusOrJob.stop_requested) return false;
    return REFRESH_JOB_STOPPABLE_STATUSES.has(statusOrJob.status);
  }
  return REFRESH_JOB_STOPPABLE_STATUSES.has(statusOrJob);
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

export type RefreshJobProgress = {
  done: number;
  total: number;
  percent: number;
  succeeded: number;
  failed: number;
  skipped: number;
  unknown: number;
};

/** 汇总刷新任务互斥分项进度（成功 / 失败 / 跳过 / 在途未明），严禁将 unknown 混算到 failed。 */
export function refreshJobProgress(
  job: Pick<RemoteRefreshJob, 'total' | 'succeeded' | 'failed'> &
    Partial<Pick<RemoteRefreshJob, 'skipped' | 'unknown'>>
): RefreshJobProgress {
  const total = Math.max(0, Number(job.total) || 0);
  const succeeded = Math.max(0, Number(job.succeeded) || 0);
  const failed = Math.max(0, Number(job.failed) || 0);
  const skipped = Math.max(0, Number(job.skipped) || 0);
  const unknown = Math.max(0, Number(job.unknown) || 0);
  const rawDone = succeeded + failed + skipped + unknown;
  if (total <= 0) {
    return { done: rawDone, total: 0, percent: 0, succeeded, failed, skipped, unknown };
  }
  const done = Math.min(rawDone, total);
  return {
    done,
    total,
    percent: Math.min(100, Math.round((done / total) * 100)),
    succeeded,
    failed,
    skipped,
    unknown
  };
}

export type RefreshJobStatusLabels = {
  queued?: string;
  waiting_worker?: string;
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
  labels: RefreshJobStatusLabels,
  isZh?: boolean
): string {
  switch (status) {
    case 'queued':
      return labels.queued ?? labels.pending;
    case 'waiting_worker':
      if (labels.waiting_worker) return labels.waiting_worker;
      if (isZh !== undefined) return isZh ? '等待执行节点' : 'Waiting for worker';
      return /[\u4e00-\u9fff]/.test(labels.pending) ? '等待执行节点' : 'Waiting for worker';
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
