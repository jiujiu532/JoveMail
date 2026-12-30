import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUpRight, RefreshCw, Square, X } from 'lucide-react';
import { useEffect, useId, useMemo, useState } from 'react';
import { toast } from 'sonner';
import '../../styles/remote-refresh-jobs.css';
import { DialogShell, IconButton, SelectDropdown } from '../../components/shared';
import { Badge, Button } from '../../components/ui';
import { useVisibleRefetchInterval } from '../../hooks/useVisibleRefetchInterval';
import { remoteFamilyLabel } from '../../lib/remoteFamilies';
import { navigateViaRouter } from '../../lib/routerBridge';
import { useText } from '../../locales';
import { useAppStore } from '../../store';
import {
  assertRefreshJobFamily,
  filterRefreshJobsByFamily,
  isRefreshJobActive,
  isRefreshJobStoppable,
  listRemoteRefreshLogs,
  refreshJobProgress,
  remoteMailboxKeys,
  stopRemoteRefreshJob,
  subscribeRemoteRefreshJobStream
} from './remoteMailboxApi';
import type { RemoteFamily, RemoteRefreshJob, RemoteRefreshLog } from './types';
import { externalJobsQuery, mergeRefreshJob } from './useExternalRefreshJobs';

type Props = {
  open: boolean;
  enabledFamilies: RemoteFamily[];
  onClose: () => void;
};

type FamilyJob = RemoteRefreshJob & { family: RemoteFamily };
type RefreshText = ReturnType<typeof useText>['remoteMailbox'];
type Outcome = { label: string; variant: 'muted' | 'secondary' | 'success' | 'warning' | 'danger' };
const LOG_PAGE_SIZE = 100;

function jobKey(job: FamilyJob) {
  return `${job.family}-${job.id}`;
}

function jobSortTimestamp(job: RemoteRefreshJob) {
  return Date.parse(job.created_at || job.started_at || '') || 0;
}

function formatCompactTime(value?: string) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  const hms = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  if (date.toDateString() === new Date().toDateString()) return hms;
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${hms}`;
}

function formatDuration(startedAt?: string, finishedAt?: string) {
  if (!startedAt || !finishedAt) return '';
  const elapsed = Date.parse(finishedAt) - Date.parse(startedAt);
  if (!Number.isFinite(elapsed) || elapsed < 0) return '';
  const seconds = Math.round(elapsed / 1000);
  if (seconds < 1) return '<1s';
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function jobOutcome(job: RemoteRefreshJob, labels: RefreshText['refreshJobStatus'], isZh: boolean): Outcome {
  const unknownCount = Math.max(0, Number(job.unknown) || 0);
  const skippedCount = Math.max(0, Number(job.skipped) || 0);
  switch (job.status) {
    case 'queued':
      return { label: isZh ? '排队中' : 'Queued', variant: 'warning' };
    case 'waiting_worker':
      return { label: isZh ? '等待执行节点' : 'Waiting for worker', variant: 'warning' };
    case 'pending':
    case 'running':
      return { label: labels[job.status], variant: 'warning' };
    case 'failed':
      return { label: labels.failed, variant: 'danger' };
    case 'stopped':
      return { label: labels.stopped, variant: 'secondary' };
    case 'completed':
      if (!job.failed && !unknownCount) return { label: labels.completed, variant: 'success' };
      if (!job.failed && unknownCount > 0) {
        return { label: isZh ? '含未明项' : 'Has unknown', variant: 'warning' };
      }
      return job.succeeded || skippedCount
        ? { label: isZh ? '部分失败' : 'Partial failure', variant: 'warning' }
        : { label: isZh ? '全部失败' : 'All failed', variant: 'danger' };
    default:
      return { label: labels.unknown, variant: 'muted' };
  }
}

function logOutcome(row: RemoteRefreshLog, labels: RefreshText['refreshLogStatus'], isZh: boolean): Outcome {
  if (row.status === 'success') return { label: labels.success, variant: 'success' };
  if (row.status === 'storage_exhausted') return { label: isZh ? '存储已满' : 'Storage full', variant: 'warning' };
  if (row.status === 'reauthorization_required' || row.source === 'reauthorization_required') {
    return { label: labels.reauthorization_required, variant: 'warning' };
  }
  if (row.status === 'degraded') return { label: labels.degraded, variant: 'warning' };
  if (row.status === 'skipped') return { label: labels.skipped, variant: 'muted' };
  return { label: labels.error, variant: 'danger' };
}

// 只展示明确的公开错误分类，不透传服务商文本或请求异常。
function publicReason(error: string | undefined, isZh: boolean) {
  switch (error) {
    case 'remote provider temporarily unavailable':
      return isZh ? '服务商暂时不可用，请稍后重试。' : 'Provider unavailable. Try again later.';
    case 'remote provider request failed':
      return isZh ? '服务商请求失败。' : 'Provider request failed.';
    case 'remote mail results are incomplete':
      return isZh ? '未能获取全部邮件。' : 'Some messages could not be retrieved.';
    case 'provider is not supported':
      return isZh ? '不支持此服务商。' : 'Unsupported provider.';
    default:
      return '';
  }
}

export function ExternalBulkRefreshDialog({ open, enabledFamilies, onClose }: Props) {
  const text = useText();
  const rm = text.remoteMailbox;
  const isZh = useAppStore((state) => state.language === 'zh-CN');
  const id = useId();
  const [selection, setSelection] = useState('');
  const families = open ? enabledFamilies : [];
  // 与页面共享每个服务商的历史列表。列表轮询、终态后的连接补读都由页面负责。
  const queries = useQueries({ queries: families.map(externalJobsQuery) });
  const jobs = queries.flatMap((query, index) => {
    const family = families[index];
    return filterRefreshJobsByFamily(query.data, family).map((job) => ({ ...job, family }));
  }).sort((a, b) =>
    Number(isRefreshJobActive(b.status)) - Number(isRefreshJobActive(a.status)) ||
    jobSortTimestamp(b) - jobSortTimestamp(a) || b.id - a.id
  );
  const runningCount = jobs.filter((job) => isRefreshJobActive(job.status)).length;
  const fetching = queries.some((query) => query.isFetching);
  const errors = families.filter((_, index) => queries[index].isError);
  const selected = jobs.find((job) => jobKey(job) === selection) ?? jobs[0];
  const selectedKey = selected ? jobKey(selected) : '';

  // 等各服务商首轮结果到齐再固定默认项，任务完成后仍留在原地查看结果。
  useEffect(() => {
    if (!fetching) setSelection(selectedKey);
  }, [fetching, selectedKey]);

  const title = isZh ? '刷新任务' : 'Refresh jobs';
  const reload = isZh ? '重新加载任务列表' : 'Reload jobs';
  return (
    <DialogShell
      open={open}
      onClose={onClose}
      backdropClassName="modal-backdrop external-refresh-backdrop"
      className="modal-panel external-refresh-drawer"
      style={{ maxHeight: '100dvh' }}
      titleId={`${id}-title`}
    >
      <header className="modal-header">
        <div className="external-refresh-title">
          <h2 id={`${id}-title`}>{title}</h2>
          {runningCount > 0 && (
            <Badge size="sm" variant="warning">
              {isZh ? `${runningCount} 个进行中` : `${runningCount} active`}
            </Badge>
          )}
        </div>
        <div className="external-refresh-actions">
          <Button
            size="sm"
            variant="ghost"
            trailingIcon={<ArrowUpRight size={14} />}
            onClick={() => {
              onClose();
              navigateViaRouter('/app/tasks');
            }}
          >
            {isZh ? '前往任务中心' : 'Task Center'}
          </Button>
          <IconButton
            title={reload}
            disabled={!queries.length || fetching}
            onClick={() => queries.forEach((query) => void query.refetch())}
          >
            <RefreshCw size={15} className={fetching ? 'animate-spin' : undefined} />
          </IconButton>
          <IconButton className="modal-close-btn" title={text.common.close} ariaLabel={text.common.close} onClick={onClose}>
            <X size={16} />
          </IconButton>
        </div>
      </header>
      {errors.length > 0 && (
        <div className="external-refresh-error" role="alert">
          {errors.map((family) => remoteFamilyLabel(family, text)).join(' / ')} · {text.common.loadFailed}
          <Button size="sm" variant="ghost" onClick={() => queries.forEach((query) => {
            if (query.isError) void query.refetch();
          })}>
            {text.common.retry}
          </Button>
        </div>
      )}
      {!selected && !errors.length && (
        <p className="external-refresh-hint" role="status">
          {fetching ? rm.refreshLoading : isZh ? '暂无刷新记录' : 'No refresh jobs yet'}
        </p>
      )}
      {selected && (
        <>
          <div className="external-refresh-jobs" role="tablist" aria-orientation="vertical" aria-label={rm.refreshJobListAria}>
            {jobs.map((job, index) => {
              const key = jobKey(job);
              const progress = refreshJobProgress(job);
              const outcome = jobOutcome(job, rm.refreshJobStatus, isZh);
              return (
                <button
                  key={key}
                  id={`${id}-${key}`}
                  type="button"
                  role="tab"
                  aria-controls={`${id}-detail`}
                  aria-selected={key === selectedKey}
                  tabIndex={key === selectedKey ? 0 : -1}
                  onClick={() => setSelection(key)}
                  onKeyDown={(event) => {
                    let next: number;
                    switch (event.key) {
                      case 'ArrowDown': next = (index + 1) % jobs.length; break;
                      case 'ArrowUp': next = (index + jobs.length - 1) % jobs.length; break;
                      case 'Home': next = 0; break;
                      case 'End': next = jobs.length - 1; break;
                      default: return;
                    }
                    event.preventDefault();
                    const nextKey = jobKey(jobs[next]);
                    setSelection(nextKey);
                    document.getElementById(`${id}-${nextKey}`)?.focus();
                  }}
                >
                  <span>{remoteFamilyLabel(job.family, text)} #{job.id}</span>
                  <span>{formatCompactTime(job.created_at || job.started_at)}</span>
                  <span>{progress.done}/{progress.total}</span>
                  <Badge size="sm" variant={outcome.variant}>
                    {job.stop_requested && isRefreshJobActive(job.status) ? rm.refreshStopping : outcome.label}
                  </Badge>
                </button>
              );
            })}
          </div>
          {/* 同号任务也按服务商重建详情，旧流、日志、历史游标和过滤项不会带入新任务。 */}
          <div role="tabpanel" className="external-refresh-detail" id={`${id}-detail`} aria-labelledby={`${id}-${selectedKey}`}>
            <JobDetail key={selectedKey} job={selected} />
          </div>
        </>
      )}
    </DialogShell>
  );
}

function JobDetail({ job }: { job: FamilyJob }) {
  const text = useText();
  const rm = text.remoteMailbox;
  const isZh = useAppStore((state) => state.language === 'zh-CN');
  const client = useQueryClient();
  const { family, id } = job;
  const active = isRefreshJobActive(job.status);
  const [interrupted, setInterrupted] = useState(false);
  const [liveLogs, setLiveLogs] = useState<RemoteRefreshLog[]>([]);
  const [before, setBefore] = useState(0);
  const [filter, setFilter] = useState('all');
  const interval = useVisibleRefetchInterval(4000);
  // 断流及终态都要单独补读最新日志，历史页保持不动。
  const mode = before ? 'history' : !active ? 'final' : interrupted ? 'poll' : 'live';
  const logs = useQuery({
    queryKey: [...remoteMailboxKeys.refreshLogs(family, id), mode, before],
    queryFn: ({ signal }) => listRemoteRefreshLogs(
      family, { jobId: id, beforeId: before || undefined, limit: LOG_PAGE_SIZE + 1 }, signal
    ),
    // 仅在同一刷新任务 (family, id) 内翻页或切换拉取模式时保留旧页，切换任务时绝不串显
    placeholderData: (prev, prevQuery) =>
      prevQuery?.queryKey[1] === family && prevQuery?.queryKey[2] === id ? prev : undefined,
    gcTime: 0,
    refetchInterval: mode === 'poll' ? interval : false
  });

  useEffect(() => {
    if (!active || interrupted) return;
    const controller = new AbortController();
    const jobsKey = remoteMailboxKeys.refreshJobs(family);
    const unsubscribe = subscribeRemoteRefreshJobStream(family, id, {
      onEvent(event) {
        if (controller.signal.aborted) return;
        if (event.event === 'log') {
          const row = event.data;
          if (row.job_id !== id) return;
          setLiveLogs((previous) => previous.some((entry) => entry.id === row.id)
            ? previous
            : [row, ...previous].slice(0, LOG_PAGE_SIZE + 1));
          return;
        }
        const update = event.data;
        if (update.id !== id || !assertRefreshJobFamily(update, family)) return;
        // 服务端先发终态快照，排完最后一批日志才发 done，不能提前掐断。
        if (event.event === 'job' && !isRefreshJobActive(update.status)) return;
        const jobs = client.setQueryData<RemoteRefreshJob[]>(jobsKey, (rows) => {
          if (!rows) return rows;
          return filterRefreshJobsByFamily(rows, family).map((row) =>
            row.id === id
              ? mergeRefreshJob(row, { ...row, ...update, revision: update.revision })
              : row
          );
        });
        const current = jobs?.find((job) => job.id === id);
        if (current) client.setQueryData(remoteMailboxKeys.refreshJob(family, id), current);
      },
      onError() {
        if (controller.signal.aborted) return;
        setInterrupted(true);
        void client.invalidateQueries({ queryKey: jobsKey });
      }
    }, { signal: controller.signal });
    return () => {
      controller.abort();
      unsubscribe();
    };
  }, [active, client, family, id, interrupted]);

  const stop = useMutation({
    mutationFn: () => stopRemoteRefreshJob(family, id),
    onSuccess: () => toast.success(rm.refreshStopRequestedToast),
    onError: () => toast.error(isZh ? '无法停止任务，请刷新后重试。' : 'Could not stop the job. Reload and try again.'),
    onSettled: () => client.invalidateQueries({ queryKey: remoteMailboxKeys.refreshJobs(family) })
  });
  const stopping = stop.isPending || stop.isSuccess || Boolean(job.stop_requested);
  const outcome = jobOutcome(job, rm.refreshJobStatus, isZh);
  const progress = refreshJobProgress(job);
  const okPct = progress.total ? Math.min(100, (progress.succeeded / progress.total) * 100) : 0;
  const failPct = progress.total ? Math.min(Math.max(0, 100 - okPct), (progress.failed / progress.total) * 100) : 0;
  const start = formatCompactTime(job.started_at);
  const duration = formatDuration(job.started_at, job.finished_at);
  const merged = useMemo(() => {
    const rows = new Map<number, RemoteRefreshLog>();
    if (active && !before) {
      for (const row of liveLogs) rows.set(row.id, row);
    }
    for (const row of logs.data ?? []) {
      if (row.job_id === id && (logs.isPlaceholderData || !before || row.id < before)) rows.set(row.id, row);
    }
    return [...rows.values()].sort((a, b) => b.id - a.id);
  }, [active, before, id, liveLogs, logs.data, logs.isPlaceholderData]);
  const page = merged.slice(0, LOG_PAGE_SIZE);
  const failed = page.filter((row) => row.status !== 'success' && row.status !== 'skipped');
  const visible = filter === 'failed' ? failed : page;
  const logTitle = isZh ? '执行明细' : 'Execution log';

  return (
    <>
      <div className="external-refresh-summary">
        <div className="external-refresh-heading">
          <h3>{remoteFamilyLabel(family, text)} · {rm.refreshJobTitle.replace('{id}', String(id))}</h3>
          {isRefreshJobStoppable(job.status) ? (
            <Button
              size="sm"
              variant="secondary"
              leadingIcon={<Square size={13} />}
              aria-label={rm.refreshStopAria}
              disabled={stopping}
              onClick={() => stop.mutate()}
            >
              {stopping ? rm.refreshStopping : rm.refreshStop}
            </Button>
          ) : (
            <Badge size="sm" variant={outcome.variant}>{outcome.label}</Badge>
          )}
        </div>
        <div className="external-refresh-meta">
          {start && <span>{rm.refreshStarted.replace('{time}', start)}</span>}
          {duration && <span>{isZh ? '耗时 ' : 'Duration '}{duration}</span>}
          <span>{rm.refreshConcurrency.replace('{n}', String(job.concurrency))}</span>
        </div>
        <div
          className="external-refresh-track"
          role="progressbar"
          aria-label={rm.refreshJobProgressAria}
          aria-valuemin={0}
          aria-valuemax={progress.total || 100}
          aria-valuenow={progress.done}
        >
          <span style={{ width: `${okPct}%` }} />
          <span style={{ width: `${failPct}%` }} />
        </div>
        <div className="external-refresh-meta">
          <strong>{progress.done}/{progress.total} ({progress.percent}%)</strong>
          <span>{isZh ? '成功' : 'Succeeded'} {progress.succeeded}</span>
          <span>{isZh ? '失败' : 'Failed'} {progress.failed}</span>
          {progress.skipped > 0 && (
            <span data-refresh-skipped-count={progress.skipped}>
              {isZh ? '跳过' : 'Skipped'} {progress.skipped}
            </span>
          )}
          {progress.unknown > 0 && (
            <span data-refresh-unknown-count={progress.unknown}>
              {isZh ? '在途未明' : 'Unknown'} {progress.unknown}
            </span>
          )}
        </div>
        {progress.unknown > 0 && (
          <div role="note" className="external-refresh-fallback" data-refresh-unknown-hint="true">
            {isZh
              ? '未明项不会自动重跑，需独立核对。'
              : 'Unknown items will not be rerun automatically and require separate verification.'}
          </div>
        )}
        {active && interrupted && (
          <div role="status" className="external-refresh-fallback">
            {isZh ? '实时连接中断，已改为定时更新。' : 'Live updates interrupted. Checking periodically.'}
          </div>
        )}
      </div>
      <div className="external-refresh-log-tools" onKeyDown={(event) => {
        // 下拉框先处理 Esc，第二次才关闭抽屉。
        if (event.key === 'Escape' && event.defaultPrevented) event.stopPropagation();
      }}>
        <h3>{logTitle}</h3>
        <SelectDropdown
          size="sm"
          ariaLabel={isZh ? '明细筛选' : 'Log filter'}
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'all', label: isZh ? `全部 (${page.length})` : `All (${page.length})` },
            { value: 'failed', label: isZh ? `仅失败 (${failed.length})` : `Failed (${failed.length})` }
          ]}
        />
        {before > 0 && (
          <Button size="sm" variant="ghost" onClick={() => setBefore(0)}>{isZh ? '回到最新' : 'Latest'}</Button>
        )}
        {merged.length > LOG_PAGE_SIZE && (
          <Button size="sm" variant="ghost" onClick={() => setBefore(page[LOG_PAGE_SIZE - 1].id)}>
            {isZh ? '加载更早记录' : 'Load older'}
          </Button>
        )}
      </div>
      <div
        key={`${before}-${filter}`}
        className="external-refresh-logs"
        role="log"
        aria-label={logTitle}
        aria-live="polite"
        tabIndex={0}
      >
        {logs.isError && (
          <div className="external-refresh-error" role="alert">
            {text.common.loadFailed}
            <Button size="sm" variant="ghost" disabled={logs.isFetching} onClick={() => void logs.refetch()}>
              {text.common.retry}
            </Button>
          </div>
        )}
        {!visible.length && !logs.isError && (
          <p className="external-refresh-hint">
            {logs.isLoading ? rm.refreshLogsLoading
              : filter === 'failed' && page.length ? (isZh ? '本页暂无失败记录' : 'No failures on this page')
              : active && !before ? rm.refreshWaitLog : rm.refreshNoLogs}
          </p>
        )}
        {visible.map((row) => {
          const result = logOutcome(row, rm.refreshLogStatus, isZh);
          const reason = publicReason(row.error, isZh);
          const source = row.source === 'graph' ? 'Graph' : row.source === 'imap' ? 'IMAP' : '';
          return (
            <div key={row.id} className="external-refresh-log-row">
              <div className="external-refresh-log-address">
                {row.address || rm.refreshConnectionFallback.replace('{id}', String(row.connection_id))}
              </div>
              <Badge size="sm" variant={result.variant}>{result.label}</Badge>
              <div className="external-refresh-meta">
                <span>{formatCompactTime(row.created_at)}</span>
                {source && <span>{source}</span>}
                {row.imported > 0 && <span>{rm.refreshImported.replace('{count}', String(row.imported))}</span>}
              </div>
              {reason && <div className="external-refresh-log-reason">{reason}</div>}
            </div>
          );
        })}
      </div>
    </>
  );
}
