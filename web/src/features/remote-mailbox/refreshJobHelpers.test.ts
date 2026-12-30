import { describe, expect, it } from 'vitest';
import enUS from '../../locales/en-US';
import zhCN from '../../locales/zh-CN';
import {
  assertRefreshJobFamily,
  filterRefreshJobsByFamily,
  isRefreshJobActive,
  isRefreshJobStoppable,
  refreshJobProgress,
  refreshJobStatusLabel,
  refreshLogStatusLabel
} from './refreshJobHelpers';
import { mergeRefreshJob } from './useExternalRefreshJobs';
import type { RemoteRefreshJob } from './types';

function job(partial: Partial<RemoteRefreshJob> & Pick<RemoteRefreshJob, 'id'>): RemoteRefreshJob {
  return {
    id: partial.id,
    family: partial.family,
    status: partial.status || 'completed',
    total: partial.total ?? 0,
    succeeded: partial.succeeded ?? 0,
    failed: partial.failed ?? 0,
    skipped: partial.skipped,
    unknown: partial.unknown,
    revision: partial.revision,
    concurrency: partial.concurrency ?? 20,
    stop_requested: partial.stop_requested
  };
}

describe('refreshJobHelpers', () => {
  it('marks queued, waiting_worker, pending, and running jobs stoppable unless stop_requested is already true', () => {
    expect(isRefreshJobStoppable('queued')).toBe(true);
    expect(isRefreshJobStoppable('waiting_worker')).toBe(true);
    expect(isRefreshJobStoppable('pending')).toBe(true);
    expect(isRefreshJobStoppable('running')).toBe(true);
    expect(isRefreshJobStoppable('completed')).toBe(false);
    expect(isRefreshJobStoppable('stopped')).toBe(false);
    expect(isRefreshJobStoppable('failed')).toBe(false);
    expect(isRefreshJobStoppable(undefined)).toBe(false);
    expect(isRefreshJobStoppable({ status: 'queued', stop_requested: false })).toBe(true);
    expect(isRefreshJobStoppable({ status: 'queued', stop_requested: true })).toBe(false);
    expect(isRefreshJobStoppable({ status: 'waiting_worker', stop_requested: false })).toBe(true);
    expect(isRefreshJobStoppable({ status: 'waiting_worker', stop_requested: true })).toBe(false);
    expect(isRefreshJobStoppable({ status: 'running', stop_requested: true })).toBe(false);
  });

  it('treats queued, waiting_worker, pending, and running as active for stream/poll', () => {
    expect(isRefreshJobActive('queued')).toBe(true);
    expect(isRefreshJobActive('waiting_worker')).toBe(true);
    expect(isRefreshJobActive('pending')).toBe(true);
    expect(isRefreshJobActive('running')).toBe(true);
    expect(isRefreshJobActive('completed')).toBe(false);
    expect(isRefreshJobActive('stopped')).toBe(false);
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

  it('computes progress percent with skipped and unknown separated from failed without exceeding 100', () => {
    expect(refreshJobProgress({ total: 10, succeeded: 4, failed: 1 })).toEqual({
      done: 5,
      total: 10,
      percent: 50,
      succeeded: 4,
      failed: 1,
      skipped: 0,
      unknown: 0
    });
    expect(
      refreshJobProgress({ total: 10, succeeded: 3, failed: 1, skipped: 2, unknown: 2 })
    ).toEqual({
      done: 8,
      total: 10,
      percent: 80,
      succeeded: 3,
      failed: 1,
      skipped: 2,
      unknown: 2
    });
    expect(refreshJobProgress({ total: 0, succeeded: 0, failed: 0 })).toEqual({
      done: 0,
      total: 0,
      percent: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
      unknown: 0
    });
    expect(refreshJobProgress({ total: 2, succeeded: 2, failed: 1, unknown: 1 }).percent).toBe(100);
  });

  it('labels known job statuses including queued and waiting_worker', () => {
    const zh = zhCN.remoteMailbox.refreshJobStatus;
    const en = enUS.remoteMailbox.refreshJobStatus;
    expect(refreshJobStatusLabel('queued', zh)).toBe('排队中');
    expect(refreshJobStatusLabel('queued', en)).toBe('Queued');
    expect(zh.waiting_worker).toBe('等待执行节点');
    expect(en.waiting_worker).toBe('Waiting for worker');
    expect(refreshJobStatusLabel('waiting_worker', zh)).toBe('等待执行节点');
    expect(refreshJobStatusLabel('waiting_worker', en)).toBe('Waiting for worker');
    expect(refreshJobStatusLabel('running', zh)).toBe(zh.running);
    expect(refreshJobStatusLabel('completed', zh)).toBe(zh.completed);
    expect(refreshJobStatusLabel('pending', zh)).toBe(zh.pending);
    expect(refreshJobStatusLabel('running', en)).toBe(en.running);
    expect(refreshJobStatusLabel('completed', en)).toBe(en.completed);
    expect(refreshJobStatusLabel('running', en)).not.toMatch(/[一-鿿]/);
    expect(refreshJobStatusLabel('weird', zh)).toBe('weird');
    expect(refreshJobStatusLabel('weird', en)).toBe('weird');
    expect(refreshJobStatusLabel(undefined, zh)).toBe(zh.unknown);
    expect(refreshJobStatusLabel(undefined, en)).toBe(en.unknown);
  });

  it('enforces monotonic revision guard and terminal/stop_requested protection in mergeRefreshJob', () => {
    const prev = job({
      id: 1,
      family: 'outlook',
      status: 'running',
      total: 10,
      succeeded: 5,
      failed: 1,
      skipped: 1,
      unknown: 1,
      revision: 8,
      stop_requested: true
    });
    // 低 revision 迟到事件被忽略，不回退
    const stale = job({
      id: 1,
      family: 'outlook',
      status: 'running',
      total: 10,
      succeeded: 2,
      failed: 0,
      revision: 6,
      stop_requested: false
    });
    expect(mergeRefreshJob(prev, stale)).toBe(prev);

    // 高 revision 推进时保留已置位的 stop_requested
    const newer = job({
      id: 1,
      family: 'outlook',
      status: 'running',
      total: 10,
      succeeded: 6,
      failed: 1,
      skipped: 1,
      unknown: 1,
      revision: 9,
      stop_requested: false
    });
    expect(mergeRefreshJob(prev, newer)).toMatchObject({
      succeeded: 6,
      revision: 9,
      stop_requested: true
    });

    // 同 revision 时终态优先
    const sameRevTerminal = job({
      id: 1,
      family: 'outlook',
      status: 'stopped',
      total: 10,
      succeeded: 5,
      failed: 1,
      skipped: 1,
      unknown: 1,
      revision: 8,
      stop_requested: false
    });
    expect(mergeRefreshJob(prev, sameRevTerminal)).toMatchObject({
      status: 'stopped',
      stop_requested: true
    });

    // 已终态后即使更高 revision 传回活跃态也不倒退
    const terminalPrev = job({ id: 1, family: 'outlook', status: 'completed', total: 10, succeeded: 10, revision: 10 });
    expect(
      mergeRefreshJob(
        terminalPrev,
        job({ id: 1, family: 'outlook', status: 'running', total: 10, succeeded: 9, revision: 11 })
      )
    ).toBe(terminalPrev);

    // 无 revision 兜底：skipped/unknown 也不允许倒退
    const noRevPrev = job({
      id: 2,
      family: 'gmail',
      status: 'running',
      total: 10,
      succeeded: 3,
      failed: 0,
      skipped: 2,
      unknown: 1
    });
    const noRevRewind = job({
      id: 2,
      family: 'gmail',
      status: 'running',
      total: 10,
      succeeded: 3,
      failed: 0,
      skipped: 1,
      unknown: 0
    });
    expect(mergeRefreshJob(noRevPrev, noRevRewind)).toBe(noRevPrev);
  });

  it('labels known log statuses from the locale maps', () => {
    const zh = zhCN.remoteMailbox.refreshLogStatus;
    const en = enUS.remoteMailbox.refreshLogStatus;
    expect(refreshLogStatusLabel('success', zh)).toBe(zh.success);
    expect(refreshLogStatusLabel('reauthorization_required', zh)).toBe(zh.reauthorization_required);
    expect(refreshLogStatusLabel('success', en)).toBe(en.success);
    expect(refreshLogStatusLabel('degraded', en)).toBe(en.degraded);
    expect(refreshLogStatusLabel('success', en)).not.toMatch(/[一-鿿]/);
    expect(refreshLogStatusLabel('weird', en)).toBe('weird');
    expect(refreshLogStatusLabel(undefined, en)).toBe('—');
  });
});
