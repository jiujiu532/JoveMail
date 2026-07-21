import { describe, expect, it } from 'vitest';
import {
  assertRefreshJobFamily,
  filterRefreshJobsByFamily,
  isRefreshJobActive,
  isRefreshJobStoppable,
  refreshJobProgress,
  refreshJobStatusLabel
} from './refreshJobHelpers';
import type { RemoteRefreshJob } from './types';

function job(partial: Partial<RemoteRefreshJob> & Pick<RemoteRefreshJob, 'id'>): RemoteRefreshJob {
  return {
    id: partial.id,
    family: partial.family,
    status: partial.status || 'completed',
    total: partial.total ?? 0,
    succeeded: partial.succeeded ?? 0,
    failed: partial.failed ?? 0,
    concurrency: partial.concurrency ?? 20,
    stop_requested: partial.stop_requested
  };
}

describe('refreshJobHelpers', () => {
  it('only marks running jobs stoppable', () => {
    expect(isRefreshJobStoppable('running')).toBe(true);
    expect(isRefreshJobStoppable('pending')).toBe(false);
    expect(isRefreshJobStoppable('completed')).toBe(false);
    expect(isRefreshJobStoppable('stopped')).toBe(false);
    expect(isRefreshJobStoppable(undefined)).toBe(false);
  });

  it('treats pending and running as active for stream/poll', () => {
    expect(isRefreshJobActive('pending')).toBe(true);
    expect(isRefreshJobActive('running')).toBe(true);
    expect(isRefreshJobActive('completed')).toBe(false);
    expect(isRefreshJobActive('failed')).toBe(false);
  });

  it('filters jobs by family and drops empty family rows', () => {
    const rows = [
      job({ id: 1, family: 'gmail', status: 'running' }),
      job({ id: 2, family: 'outlook', status: 'completed' }),
      job({ id: 3, family: 'Gmail', status: 'stopped' }),
      job({ id: 4, family: '', status: 'running' }),
      job({ id: 5, status: 'running' })
    ];
    expect(filterRefreshJobsByFamily(rows, 'gmail').map((row) => row.id)).toEqual([1, 3]);
    expect(filterRefreshJobsByFamily(rows, 'outlook').map((row) => row.id)).toEqual([2]);
    expect(filterRefreshJobsByFamily(null, 'gmail')).toEqual([]);
  });

  it('assertRefreshJobFamily rejects mismatched jobs', () => {
    expect(assertRefreshJobFamily(job({ id: 1, family: 'gmail' }), 'gmail')?.id).toBe(1);
    expect(assertRefreshJobFamily(job({ id: 2, family: 'outlook' }), 'gmail')).toBeNull();
    expect(assertRefreshJobFamily(job({ id: 3 }), 'gmail')).toBeNull();
  });

  it('computes progress percent without exceeding 100', () => {
    expect(refreshJobProgress({ total: 10, succeeded: 4, failed: 1 })).toEqual({
      done: 5,
      total: 10,
      percent: 50
    });
    expect(refreshJobProgress({ total: 0, succeeded: 0, failed: 0 })).toEqual({
      done: 0,
      total: 0,
      percent: 0
    });
    expect(refreshJobProgress({ total: 2, succeeded: 2, failed: 1 }).percent).toBe(100);
  });

  it('labels known statuses in Chinese', () => {
    expect(refreshJobStatusLabel('running')).toBe('运行中');
    expect(refreshJobStatusLabel('completed')).toBe('已完成');
    expect(refreshJobStatusLabel('weird')).toBe('weird');
  });
});
