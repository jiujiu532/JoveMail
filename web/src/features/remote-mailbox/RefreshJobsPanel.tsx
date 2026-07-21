import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw, Square } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import '../../styles/remote-refresh-jobs.css';
import { Badge, Button } from '../../components/ui';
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
  subscribeRemoteRefreshJobStream
} from './remoteMailboxApi';
import type { RemoteFamily, RemoteRefreshJob, RemoteRefreshLog } from './types';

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
  if (status === 'running' || status === 'pending') return 'warning';
  if (status === 'completed') return 'success';
  if (status === 'failed') return 'danger';
  if (status === 'stopped') return 'secondary';
  if (status === 'success') return 'success';
  if (status === 'error' || status === 'reauthorization_required') return 'danger';
  if (status === 'degraded') return 'warning';
  return 'muted';
}

export function RefreshJobsPanel({ family, selectedConnectionIds = [], canCreate = true }: Props) {
  const queryClient = useQueryClient();
  const [selectedJobId, setSelectedJobId] = useState<number | null>(null);
  const [onlyFailed, setOnlyFailed] = useState(false);
  const [liveLogs, setLiveLogs] = useState<RemoteRefreshLog[]>([]);
  const [streamError, setStreamError] = useState<string | null>(null);

  const jobsQuery = useQuery({
    queryKey: remoteMailboxKeys.refreshJobs(family),
    queryFn: () => listRemoteRefreshJobs(family, 30),
    refetchInterval: (query) => {
      const rows = query.state.data || [];
      return rows.some((job) => isRefreshJobActive(job.status)) ? 5000 : false;
    }
  });

  const jobs = useMemo(() => (Array.isArray(jobsQuery.data) ? jobsQuery.data : []), [jobsQuery.data]);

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
  }, [family]);

  const selectedJobFromList = jobs.find((job) => job.id === selectedJobId) || null;

  const jobDetailQuery = useQuery({
    queryKey: remoteMailboxKeys.refreshJob(family, selectedJobId || 0),
    queryFn: () => getRemoteRefreshJob(family, selectedJobId!),
    enabled: Boolean(selectedJobId),
    refetchInterval: (query) => (isRefreshJobActive(query.state.data?.status) ? 4000 : false)
  });

  const logsQuery = useQuery({
    queryKey: remoteMailboxKeys.refreshLogs(family, selectedJobId || 0),
    queryFn: () => listRemoteRefreshLogs(family, { jobId: selectedJobId!, limit: 100 }),
    enabled: Boolean(selectedJobId)
  });

  const activeJob: RemoteRefreshJob | null = jobDetailQuery.data || selectedJobFromList;
  const activeStatus = activeJob?.status;
  const streamNeeded = Boolean(selectedJobId && isRefreshJobActive(activeStatus));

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
          if (event.event === 'job' || event.event === 'done') {
            const jobFamily = (event.data.family || family).trim().toLowerCase();
            if (jobFamily !== family) return;
            queryClient.setQueryData(remoteMailboxKeys.refreshJob(family, jobId), event.data);
            queryClient.setQueryData<RemoteRefreshJob[]>(remoteMailboxKeys.refreshJobs(family), (prev) => {
              const list = Array.isArray(prev) ? prev.slice() : [];
              const idx = list.findIndex((row) => row.id === event.data.id);
              if (idx >= 0) list[idx] = { ...list[idx], ...event.data };
              else list.unshift(event.data);
              return filterRefreshJobsByFamily(list, family);
            });
            if (event.event === 'done') {
              void queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.refreshJobs(family) });
              void queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.refreshLogs(family, jobId) });
              void queryClient.invalidateQueries({ queryKey: ['remote-connections', family] });
            }
          }
          if (event.event === 'log') {
            setLiveLogs((prev) => {
              if (prev.some((row) => row.id === event.data.id)) return prev;
              return [event.data, ...prev].slice(0, 100);
            });
          }
        },
        onError: (error) => {
          setStreamError(error.message || '进度流中断');
          void queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.refreshJob(family, jobId) });
          void queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.refreshJobs(family) });
          void queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.refreshLogs(family, jobId) });
        }
      },
      { signal: controller.signal }
    );

    return () => {
      controller.abort();
      unsubscribe();
    };
  }, [streamNeeded, selectedJobId, family, queryClient]);

  // Reset live buffer when switching jobs; REST logs take over for historical rows.
  useEffect(() => {
    setLiveLogs([]);
    setStreamError(null);
  }, [selectedJobId]);

  const createJob = useMutation({
    mutationFn: () =>
      createRemoteRefreshJob({
        family,
        only_failed: onlyFailed,
        connection_ids: selectedConnectionIds.length > 0 ? selectedConnectionIds : undefined
      }),
    onSuccess: async (job) => {
      toast.success(`已创建刷新任务 #${job.id}（共 ${job.total} 个连接）`);
      setSelectedJobId(job.id);
      await queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.refreshJobs(family) });
      queryClient.setQueryData(remoteMailboxKeys.refreshJob(family, job.id), job);
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const stopJob = useMutation({
    mutationFn: (jobId: number) => stopRemoteRefreshJob(family, jobId),
    onSuccess: async (_, jobId) => {
      toast.success('已请求停止任务');
      await queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.refreshJob(family, jobId) });
      await queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.refreshJobs(family) });
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const restLogs = useMemo(() => (Array.isArray(logsQuery.data) ? logsQuery.data : []), [logsQuery.data]);
  const mergedLogs = useMemo(() => {
    const byId = new Map<number, RemoteRefreshLog>();
    for (const row of restLogs) byId.set(row.id, row);
    for (const row of liveLogs) byId.set(row.id, row);
    return Array.from(byId.values()).sort((a, b) => b.id - a.id).slice(0, 100);
  }, [restLogs, liveLogs]);

  const progress = activeJob ? refreshJobProgress(activeJob) : null;
  const scopeHint =
    selectedConnectionIds.length > 0
      ? `已选 ${selectedConnectionIds.length} 个连接`
      : onlyFailed
        ? '当前 family 下失败/需重授权连接'
        : '当前 family 全部连接';

  return (
    <section className="remote-refresh-panel" aria-label="批量刷新任务">
      <div className="remote-refresh-panel-header">
        <div className="remote-refresh-panel-title-block">
          <h3 className="remote-refresh-panel-title">批量刷新</h3>
          <p className="remote-refresh-panel-desc">
            生产级并发同步（默认 20，最大 50）。进度与日志已脱敏；不会展示凭据。
          </p>
        </div>
        <div className="remote-refresh-panel-actions">
          <label className="remote-refresh-checkbox">
            <input
              type="checkbox"
              checked={onlyFailed}
              onChange={(event) => setOnlyFailed(event.target.checked)}
            />
            <span>仅失败/需重授权</span>
          </label>
          <Button
            variant="secondary"
            size="sm"
            leadingIcon={<RefreshCw size={14} />}
            disabled={!canCreate || createJob.isPending}
            onClick={() => createJob.mutate()}
            aria-label="开始批量刷新"
          >
            {createJob.isPending ? '创建中…' : '开始刷新'}
          </Button>
        </div>
      </div>

      <p className="remote-refresh-scope-hint">范围：{scopeHint}</p>

      <div className="remote-refresh-layout">
        <div className="remote-refresh-job-list" role="tablist" aria-label="刷新任务列表">
          {jobsQuery.isLoading ? (
            <div className="remote-refresh-empty">加载任务…</div>
          ) : jobsQuery.isError ? (
            <div className="remote-refresh-empty remote-refresh-error">{jobsQuery.error.message}</div>
          ) : jobs.length === 0 ? (
            <div className="remote-refresh-empty">暂无本 family 的刷新任务</div>
          ) : (
            jobs.map((job) => {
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
                      {refreshJobStatusLabel(job.status)}
                    </Badge>
                  </div>
                  <div className="remote-refresh-job-item-meta">
                    {p.done}/{p.total} · 成功 {job.succeeded} · 失败 {job.failed}
                  </div>
                  {job.stop_requested ? (
                    <div className="remote-refresh-job-item-flag">停止请求中</div>
                  ) : null}
                </button>
              );
            })
          )}
        </div>

        <div className="remote-refresh-detail" role="tabpanel" aria-label="刷新任务详情">
          {!activeJob ? (
            <div className="remote-refresh-empty">选择或创建一个刷新任务</div>
          ) : (
            <>
              <div className="remote-refresh-detail-header">
                <div>
                  <div className="remote-refresh-detail-title">
                    任务 #{activeJob.id}
                    <Badge size="sm" variant={statusBadgeVariant(activeJob.status)}>
                      {refreshJobStatusLabel(activeJob.status)}
                    </Badge>
                  </div>
                  <div className="remote-refresh-detail-meta">
                    并发 {activeJob.concurrency}
                    {activeJob.started_at ? ` · 开始 ${formatTime(activeJob.started_at)}` : ''}
                    {activeJob.finished_at ? ` · 结束 ${formatTime(activeJob.finished_at)}` : ''}
                  </div>
                </div>
                {isRefreshJobStoppable(activeJob.status) ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    leadingIcon={<Square size={14} />}
                    disabled={stopJob.isPending || Boolean(activeJob.stop_requested)}
                    onClick={() => stopJob.mutate(activeJob.id)}
                    aria-label="停止刷新任务"
                  >
                    {activeJob.stop_requested ? '停止中…' : '停止'}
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
                    aria-label="任务进度"
                  >
                    <div
                      className="remote-refresh-progress-fill"
                      style={{ width: `${progress.percent}%` }}
                    />
                  </div>
                  <div className="remote-refresh-progress-text">
                    {progress.done}/{progress.total}（{progress.percent}%）· 成功 {activeJob.succeeded} · 失败{' '}
                    {activeJob.failed}
                  </div>
                </div>
              ) : null}

              {streamError ? (
                <div className="remote-refresh-stream-warn" role="status">
                  进度流中断：{streamError}。已回退为轮询任务状态。
                </div>
              ) : null}

              <div className="remote-refresh-log-header">连接日志（脱敏）</div>
              <div className="remote-refresh-log-list" role="log" aria-live="polite">
                {logsQuery.isLoading && mergedLogs.length === 0 ? (
                  <div className="remote-refresh-empty">加载日志…</div>
                ) : mergedLogs.length === 0 ? (
                  <div className="remote-refresh-empty">
                    {isRefreshJobActive(activeJob.status) ? '等待首条日志…' : '无日志'}
                  </div>
                ) : (
                  mergedLogs.map((row) => (
                    <div key={row.id} className="remote-refresh-log-row">
                      <div className="remote-refresh-log-row-top">
                        <span className="remote-refresh-log-address">{row.address || `连接 #${row.connection_id}`}</span>
                        <Badge size="sm" variant={statusBadgeVariant(row.status)}>
                          {refreshLogStatusLabel(row.status)}
                        </Badge>
                      </div>
                      <div className="remote-refresh-log-row-meta">
                        {row.imported ? `导入 ${row.imported}` : null}
                        {row.source ? `${row.imported ? ' · ' : ''}${row.source}` : null}
                        {row.created_at ? `${row.imported || row.source ? ' · ' : ''}${formatTime(row.created_at)}` : null}
                      </div>
                      {row.error ? <div className="remote-refresh-log-error">{row.error}</div> : null}
                    </div>
                  ))
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </section>
  );
}

function formatTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}
