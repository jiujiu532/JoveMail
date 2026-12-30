import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, RefreshCw, Square } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import '../../styles/remote-refresh-jobs.css';
import { Badge, Button } from '../../components/ui';
import { useAppStore } from '../../store';
import { useText } from '../../locales';
import {
  createRemoteRefreshJob,
  filterRefreshJobsByFamily,
  getRemoteRefreshJob,
  isRefreshJobActive,
  isRefreshJobStoppable,
  listRemoteRefreshJobs,
  listRemoteRefreshLogs,
  refreshJobProgress,
  refreshJobStatusLabel,
  refreshLogStatusLabel,
  remoteMailboxKeys,
  stopRemoteRefreshJob,
  subscribeRemoteRefreshJobStream,
} from './remoteMailboxApi';
import type { RemoteFamily, RemoteRefreshJob, RemoteRefreshLog } from './types';
import { mergeRefreshJob } from './useExternalRefreshJobs';

const logPageSize = 100;

type Props = {
  family: RemoteFamily;
  /** Optional explicit connection IDs; empty means all connections in family. */
  selectedConnectionIds?: number[];
  /**
   * Soft disable create when the family has no connections at all.
   * Must not depend on group/tag filtered list emptiness.
   */
  canCreate?: boolean;
};

function statusBadgeVariant(
  status: string
): 'default' | 'secondary' | 'success' | 'warning' | 'danger' | 'outline' | 'muted' {
  if (status === 'running' || status === 'pending' || status === 'queued' || status === 'waiting_worker') {
    return 'warning';
  }
  if (status === 'completed') return 'success';
  if (status === 'failed') return 'danger';
  if (status === 'stopped') return 'secondary';
  if (status === 'success') return 'success';
  if (status === 'error' || status === 'reauthorization_required') return 'danger';
  if (status === 'degraded' || status === 'storage_exhausted') return 'warning';
  return 'muted';
}

export function RefreshJobsPanel({ family, selectedConnectionIds = [], canCreate = true }: Props) {
  const text = useText();
  const rm = text.remoteMailbox;
  const isZh = useAppStore((s) => s.language === 'zh-CN');
  const [history, setHistory] = useState<{
    family: RemoteFamily;
    jobId: number;
    before: number;
  } | null>(null);
  const queryClient = useQueryClient();
  const [selectedJobId, setSelectedJobId] = useState<number | null>(null);
  const [onlyFailed, setOnlyFailed] = useState(false);
  const [liveLogs, setLiveLogs] = useState<RemoteRefreshLog[]>([]);
  const [streamError, setStreamError] = useState<string | null>(null);
  // 用户手动开合意图；null 表示交给「有任务在跑就展开」的默认规则。
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);

  const jobsQuery = useQuery({
    queryKey: remoteMailboxKeys.refreshJobs(family),
    queryFn: () => listRemoteRefreshJobs(family, 30),
    refetchInterval: (query) => {
      const rows = query.state.data || [];
      return rows.some((job) => isRefreshJobActive(job.status)) ? 5000 : false;
    },
  });

  const jobs = useMemo(
    () => (Array.isArray(jobsQuery.data) ? jobsQuery.data : []),
    [jobsQuery.data]
  );

  useEffect(() => {
    if (selectedJobId == null) {
      if (jobs[0]) setSelectedJobId(jobs[0].id);
      return;
    }
    if (jobs.length > 0 && !jobs.some((job) => job.id === selectedJobId)) {
      setSelectedJobId(jobs[0]?.id ?? null);
    }
  }, [jobs, selectedJobId]);

  // Clear selection when the manager switches Gmail ↔ Outlook.
  useEffect(() => {
    setSelectedJobId(null);
    setLiveLogs([]);
    setStreamError(null);
    setManualOpen(null);
  }, [family]);

  const selectedJobFromList = jobs.find((job) => job.id === selectedJobId) || null;

  const jobDetailQuery = useQuery({
    queryKey: remoteMailboxKeys.refreshJob(family, selectedJobId || 0),
    queryFn: () => getRemoteRefreshJob(family, selectedJobId!),
    enabled: Boolean(selectedJobId),
    refetchInterval: (query) => (isRefreshJobActive(query.state.data?.status) ? 4000 : false),
  });

  const activeJob: RemoteRefreshJob | null = jobDetailQuery.data || selectedJobFromList;
  const activeStatus = activeJob?.status;
  const streamNeeded = Boolean(selectedJobId && isRefreshJobActive(activeStatus));

  // 终态单独补读，避免轮询先于流结束时沿用旧缓存。历史翻页只保留当前页。
  const before = history?.family === family && history.jobId === selectedJobId ? history.before : 0;
  const logsQuery = useQuery({
    queryKey: [...remoteMailboxKeys.refreshLogs(family, selectedJobId || 0), streamNeeded, before],
    queryFn: ({ signal }) =>
      listRemoteRefreshLogs(
        family,
        { jobId: selectedJobId!, limit: logPageSize + 1, beforeId: before || undefined },
        signal
      ),
    enabled: Boolean(selectedJobId && activeJob),
    // 仅在同一刷新任务 (family, selectedJobId) 内翻页或切换拉取模式时保留旧页，切换任务时清空加载
    placeholderData: (prev, prevQuery) =>
      selectedJobId != null &&
      prevQuery?.queryKey[1] === family &&
      prevQuery?.queryKey[2] === selectedJobId
        ? prev
        : undefined,
    gcTime: 0,
    refetchInterval: streamNeeded && streamError ? 4000 : false,
  });

  // Named event-stream for the selected active job; aborts on family/job/unmount.
  useEffect(() => {
    if (!streamNeeded || !selectedJobId) {
      return undefined;
    }
    const jobId = selectedJobId;
    const controller = new AbortController();
    setStreamError(null);

    const unsubscribe = subscribeRemoteRefreshJobStream(
      family,
      jobId,
      {
        onEvent: (event) => {
          if (controller.signal.aborted) return;
          if (event.event === 'job' || event.event === 'done') {
            if (event.event === 'job' && !isRefreshJobActive(event.data.status)) return;
            const jobFamily = (event.data.family || family).trim().toLowerCase();
            if (jobFamily !== family) return;
            queryClient.setQueryData<RemoteRefreshJob>(
              remoteMailboxKeys.refreshJob(family, jobId),
              (prev) => (prev ? mergeRefreshJob(prev, event.data) : event.data)
            );
            queryClient.setQueryData<RemoteRefreshJob[]>(
              remoteMailboxKeys.refreshJobs(family),
              (prev) => {
                const list = Array.isArray(prev) ? prev.slice() : [];
                const idx = list.findIndex((row) => row.id === event.data.id);
                if (idx >= 0) {
                  list[idx] = mergeRefreshJob(list[idx], {
                    ...list[idx],
                    ...event.data,
                    revision: event.data.revision
                  });
                } else {
                  list.unshift(event.data);
                }
                return filterRefreshJobsByFamily(list, family);
              }
            );
            if (event.event === 'done') {
              void queryClient.invalidateQueries({
                queryKey: remoteMailboxKeys.refreshJobs(family),
              });
              void queryClient.invalidateQueries({
                queryKey: remoteMailboxKeys.refreshLogs(family, jobId),
              });
              void queryClient.invalidateQueries({ queryKey: ['remote-connections', family] });
            }
          }
          if (event.event === 'log') {
            if (event.data.job_id !== jobId) return;
            setLiveLogs((prev) => {
              if (prev.some((row) => row.id === event.data.id)) return prev;
              return [event.data, ...prev].slice(0, logPageSize + 1);
            });
          }
        },
        onError: () => {
          if (controller.signal.aborted) return;
          setStreamError(rm.refreshStreamFallback);
          void queryClient.invalidateQueries({
            queryKey: remoteMailboxKeys.refreshJob(family, jobId),
          });
          void queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.refreshJobs(family) });
          void queryClient.invalidateQueries({
            queryKey: remoteMailboxKeys.refreshLogs(family, jobId),
          });
        },
      },
      { signal: controller.signal }
    );

    return () => {
      controller.abort();
      unsubscribe();
    };
  }, [streamNeeded, selectedJobId, family, queryClient, rm.refreshStreamFallback]);

  // Reset live buffer when switching jobs; REST logs take over for historical rows.
  useEffect(() => {
    setLiveLogs([]);
    setStreamError(null);
    setHistory(null);
  }, [family, selectedJobId]);

  const createJob = useMutation({
    mutationFn: () =>
      createRemoteRefreshJob({
        family,
        only_failed: onlyFailed,
        connection_ids: selectedConnectionIds.length > 0 ? selectedConnectionIds : undefined,
      }),
    onSuccess: async (job) => {
      toast.success(
        rm.refreshCreated.replace('{id}', String(job.id)).replace('{total}', String(job.total))
      );
      setSelectedJobId(job.id);
      await queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.refreshJobs(family) });
      queryClient.setQueryData(remoteMailboxKeys.refreshJob(family, job.id), job);
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const stopJob = useMutation({
    mutationFn: (jobId: number) => stopRemoteRefreshJob(family, jobId),
    onSuccess: async (_, jobId) => {
      toast.success(rm.refreshStopRequestedToast);
      await queryClient.invalidateQueries({
        queryKey: remoteMailboxKeys.refreshJob(family, jobId),
      });
      await queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.refreshJobs(family) });
    },
    onError: (err: Error) => toast.error(err.message),
  });

  const restLogs = useMemo(
    () => (Array.isArray(logsQuery.data) ? logsQuery.data : []),
    [logsQuery.data]
  );
  const mergedLogs = useMemo(() => {
    const byId = new Map<number, RemoteRefreshLog>();
    for (const row of restLogs) if (row.job_id === selectedJobId) byId.set(row.id, row);
    if (!before && streamNeeded) {
      for (const row of liveLogs) if (row.job_id === selectedJobId) byId.set(row.id, row);
    }
    return Array.from(byId.values()).sort((a, b) => b.id - a.id);
  }, [restLogs, liveLogs, before, streamNeeded, selectedJobId]);
  const pageLogs = mergedLogs.slice(0, logPageSize);

  const progress = activeJob ? refreshJobProgress(activeJob) : null;
  const scopeHint =
    selectedConnectionIds.length > 0
      ? rm.refreshScopeSelected.replace('{count}', String(selectedConnectionIds.length))
      : onlyFailed
        ? rm.refreshScopeFailed
        : rm.refreshScopeAll;

  const runningJob = jobs.find((job) => isRefreshJobActive(job.status)) || null;
  // 有任务在跑时强制展开，避免进度被折叠隐藏；其余情况尊重用户的手动开合。
  const expanded = runningJob ? true : (manualOpen ?? false);
  const hasJobs = jobs.length > 0;
  const runningProgress = runningJob ? refreshJobProgress(runningJob) : null;
  const jobStatusLabels = rm.refreshJobStatus;
  const logStatusLabels = rm.refreshLogStatus;

  return (
    <section className="remote-refresh-panel" aria-label={rm.refreshAria}>
      <div className="remote-refresh-bar">
        <button
          type="button"
          className="remote-refresh-bar-toggle"
          onClick={() => setManualOpen(!expanded)}
          disabled={Boolean(runningJob)}
          aria-expanded={expanded}
          aria-controls="remote-refresh-body"
        >
          <ChevronDown
            size={14}
            className={`remote-refresh-caret ${expanded ? 'is-open' : ''}`}
            aria-hidden
          />
          <span className="remote-refresh-bar-title">{rm.refreshTitle}</span>
        </button>

        {runningJob && runningProgress ? (
          <div className="remote-refresh-bar-live">
            <span className="remote-refresh-bar-jobid">#{runningJob.id}</span>
            <div
              className="remote-refresh-bar-progress"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={runningProgress.total > 0 ? runningProgress.total : 100}
              aria-valuenow={runningProgress.done}
              aria-label={rm.refreshProgressAria}
            >
              <div
                className="remote-refresh-bar-progress-fill"
                style={{ width: `${runningProgress.percent}%` }}
              />
            </div>
            <span className="remote-refresh-bar-count">
              {runningProgress.done}/{runningProgress.total}
            </span>
          </div>
        ) : (
          <span className="remote-refresh-bar-scope">
            {rm.refreshScopePrefix.replace('{scope}', scopeHint)}
          </span>
        )}

        <div className="remote-refresh-bar-actions">
          <label className="remote-refresh-checkbox">
            <input
              type="checkbox"
              checked={onlyFailed}
              onChange={(event) => setOnlyFailed(event.target.checked)}
            />
            <span>{rm.refreshOnlyFailed}</span>
          </label>
          <Button
            variant="secondary"
            size="sm"
            leadingIcon={<RefreshCw size={14} />}
            disabled={!canCreate || createJob.isPending}
            onClick={() => createJob.mutate()}
            aria-label={rm.refreshStartAria}
          >
            {createJob.isPending ? rm.refreshCreating : rm.refreshStart}
          </Button>
        </div>
      </div>

      {expanded ? (
        <div className="remote-refresh-body" id="remote-refresh-body">
          {!hasJobs ? (
            <p className="remote-refresh-hint">
              {jobsQuery.isLoading
                ? rm.refreshLoading
                : jobsQuery.isError
                  ? jobsQuery.error.message
                  : rm.refreshEmpty}
            </p>
          ) : (
            <div className="remote-refresh-layout">
              <div
                className="remote-refresh-job-list"
                role="tablist"
                aria-label={rm.refreshJobListAria}
              >
                {jobs.map((job) => {
                  const p = refreshJobProgress(job);
                  const selected = job.id === selectedJobId;
                  return (
                    <button
                      key={job.id}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      tabIndex={selected ? 0 : -1}
                      className={`remote-refresh-job-item ${selected ? 'is-selected' : ''}`}
                      onClick={() => setSelectedJobId(job.id)}
                    >
                      <div className="remote-refresh-job-item-top">
                        <span className="remote-refresh-job-id">#{job.id}</span>
                        <Badge size="sm" variant={statusBadgeVariant(job.status)}>
                          {refreshJobStatusLabel(job.status, jobStatusLabels, isZh)}
                        </Badge>
                      </div>
                      <div className="remote-refresh-job-item-meta">
                        {rm.refreshJobMeta
                          .replace('{done}', String(p.done))
                          .replace('{total}', String(p.total))
                          .replace('{ok}', String(p.succeeded))
                          .replace('{fail}', String(p.failed))}
                        {p.skipped > 0
                          ? ` · ${isZh ? '跳过' : 'Skipped'} ${p.skipped}`
                          : ''}
                        {p.unknown > 0
                          ? ` · ${isZh ? '在途未明' : 'Unknown'} ${p.unknown}`
                          : ''}
                      </div>
                      {job.stop_requested ? (
                        <div className="remote-refresh-job-item-flag">
                          {rm.refreshStopRequested}
                        </div>
                      ) : null}
                    </button>
                  );
                })}
              </div>

              <div
                className="remote-refresh-detail"
                role="tabpanel"
                aria-label={rm.refreshDetailAria}
              >
                {!activeJob ? (
                  <p className="remote-refresh-hint">{rm.refreshPickJob}</p>
                ) : (
                  <>
                    <div className="remote-refresh-detail-header">
                      <div>
                        <div className="remote-refresh-detail-title">
                          {rm.refreshJobTitle.replace('{id}', String(activeJob.id))}
                          <Badge size="sm" variant={statusBadgeVariant(activeJob.status)}>
                            {refreshJobStatusLabel(activeJob.status, jobStatusLabels, isZh)}
                          </Badge>
                        </div>
                        <div className="remote-refresh-detail-meta">
                          {rm.refreshConcurrency.replace('{n}', String(activeJob.concurrency))}
                          {activeJob.started_at
                            ? ` · ${rm.refreshStarted.replace('{time}', formatTime(activeJob.started_at))}`
                            : ''}
                          {activeJob.finished_at
                            ? ` · ${rm.refreshFinished.replace('{time}', formatTime(activeJob.finished_at))}`
                            : ''}
                        </div>
                      </div>
                      {isRefreshJobStoppable(activeJob.status) ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          leadingIcon={<Square size={14} />}
                          disabled={stopJob.isPending || Boolean(activeJob.stop_requested)}
                          onClick={() => stopJob.mutate(activeJob.id)}
                          aria-label={rm.refreshStopAria}
                        >
                          {activeJob.stop_requested ? rm.refreshStopping : rm.refreshStop}
                        </Button>
                      ) : null}
                    </div>

                    {progress ? (
                      <div className="remote-refresh-progress">
                        <div
                          className="remote-refresh-progress-bar"
                          role="progressbar"
                          aria-valuemin={0}
                          aria-valuemax={progress.total > 0 ? progress.total : 100}
                          aria-valuenow={progress.done}
                          aria-label={rm.refreshJobProgressAria}
                        >
                          <div
                            className="remote-refresh-progress-fill"
                            style={{ width: `${progress.percent}%` }}
                          />
                        </div>
                        <div className="remote-refresh-progress-text">
                          {rm.refreshProgressText
                            .replace('{done}', String(progress.done))
                            .replace('{total}', String(progress.total))
                            .replace('{percent}', String(progress.percent))
                            .replace('{ok}', String(progress.succeeded))
                            .replace('{fail}', String(progress.failed))}
                          {progress.skipped > 0
                            ? ` · ${isZh ? '跳过' : 'Skipped'} ${progress.skipped}`
                            : ''}
                          {progress.unknown > 0
                            ? ` · ${isZh ? '在途未明' : 'Unknown'} ${progress.unknown}`
                            : ''}
                        </div>
                        {progress.unknown > 0 ? (
                          <div className="remote-refresh-stream-warn" role="note">
                            {isZh
                              ? '未明项不会自动重跑，需独立核对。'
                              : 'Unknown items will not be rerun automatically and require separate verification.'}
                          </div>
                        ) : null}
                      </div>
                    ) : null}

                    <div>
                      {streamError && streamNeeded ? (
                        <div className="remote-refresh-stream-warn" role="status">
                          {rm.refreshStreamInterrupted.replace('{error}', streamError)}
                        </div>
                      ) : null}
                      <div className="remote-refresh-log-header flex flex-wrap items-center gap-1">
                        <span className="mr-auto">{rm.refreshLogsTitle}</span>
                        {before ? (
                          <Button size="sm" variant="ghost" onClick={() => setHistory(null)}>
                            {isZh ? '回到最新' : 'Latest'}
                          </Button>
                        ) : null}
                        {mergedLogs.length > logPageSize ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() =>
                              setHistory({
                                family,
                                jobId: activeJob.id,
                                before: pageLogs[logPageSize - 1].id,
                              })
                            }
                          >
                            {rm.nextPage}
                          </Button>
                        ) : null}
                      </div>
                    </div>
                    <div
                      key={before}
                      className="remote-refresh-log-list"
                      role="log"
                      aria-live="polite"
                    >
                      {logsQuery.isError ? (
                        <div role="alert">
                          {text.common.loadFailed}{' '}
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => void logsQuery.refetch()}
                          >
                            {text.common.retry}
                          </Button>
                        </div>
                      ) : logsQuery.isLoading && mergedLogs.length === 0 ? (
                        <p className="remote-refresh-hint">{rm.refreshLogsLoading}</p>
                      ) : mergedLogs.length === 0 ? (
                        <p className="remote-refresh-hint">
                          {isRefreshJobActive(activeJob.status)
                            ? rm.refreshWaitLog
                            : rm.refreshNoLogs}
                        </p>
                      ) : (
                        pageLogs.map((row) => (
                          <div key={row.id} className="remote-refresh-log-row">
                            <div className="remote-refresh-log-row-top">
                              <span className="remote-refresh-log-address">
                                {row.address ||
                                  rm.refreshConnectionFallback.replace(
                                    '{id}',
                                    String(row.connection_id)
                                  )}
                              </span>
                              <Badge size="sm" variant={statusBadgeVariant(row.status)}>
                                {row.status === 'storage_exhausted'
                                  ? isZh
                                    ? '存储空间不足，未完成'
                                    : 'Incomplete · storage full'
                                  : refreshLogStatusLabel(row.status, logStatusLabels)}
                              </Badge>
                            </div>
                            <div className="remote-refresh-log-row-meta">
                              {row.imported
                                ? rm.refreshImported.replace('{count}', String(row.imported))
                                : null}
                              {row.source ? `${row.imported ? ' · ' : ''}${row.source}` : null}
                              {row.created_at
                                ? `${row.imported || row.source ? ' · ' : ''}${formatTime(row.created_at)}`
                                : null}
                            </div>
                            {row.error ? (
                              <div className="remote-refresh-log-error">{row.error}</div>
                            ) : null}
                          </div>
                        ))
                      )}
                    </div>
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      ) : null}
    </section>
  );
}

function formatTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}
