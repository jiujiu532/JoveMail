import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { KeyRound, Square } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { Badge, Button } from '../../components/ui';
import {
  createRemoteAutoAuthJob,
  getRemoteAutoAuthJob,
  isRefreshJobActive,
  isRefreshJobStoppable,
  listRemoteAutoAuthJobs,
  refreshJobProgress,
  refreshJobStatusLabel,
  remoteMailboxKeys,
  stopRemoteAutoAuthJob
} from './remoteMailboxApi';
import type { CreateRemoteAutoAuthItemInput, RemoteAutoAuthJob, RemoteFamily } from './types';

type Props = {
  family: RemoteFamily;
};

/** Parse multi-line `email----password----client_id?----proxy?` rows.
 * Only `----` or tab are separators — never comma (passwords/proxies may contain `,`). */
export function parseAutoAuthLines(text: string): {
  items: CreateRemoteAutoAuthItemInput[];
  errors: string[];
} {
  const items: CreateRemoteAutoAuthItemInput[] = [];
  const errors: string[] = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const parts = (line.includes('----') ? line.split('----') : line.split('\t')).map((p) => p.trim());
    if (parts.length < 2) {
      errors.push(`第 ${index + 1} 行：需要 email----password`);
      return;
    }
    const [email, mailboxPassword, clientId, proxyUrl] = parts;
    if (!email || !mailboxPassword) {
      errors.push(`第 ${index + 1} 行：邮箱与密码不能为空`);
      return;
    }
    const item: CreateRemoteAutoAuthItemInput = { email, mailbox_password: mailboxPassword };
    if (clientId) item.client_id = clientId;
    if (proxyUrl) item.proxy_url = proxyUrl;
    items.push(item);
  });
  return { items, errors };
}

function statusVariant(
  status: string
): 'default' | 'secondary' | 'success' | 'warning' | 'danger' | 'outline' | 'muted' {
  if (status === 'running' || status === 'pending') return 'warning';
  if (status === 'completed' || status === 'succeeded' || status === 'success') return 'success';
  if (status === 'failed' || status === 'error') return 'danger';
  if (status === 'stopped' || status === 'skipped') return 'secondary';
  return 'muted';
}

export function AutoAuthJobsPanel({ family }: Props) {
  const enabled = family === 'outlook';
  const queryClient = useQueryClient();
  const [text, setText] = useState('');
  const [selectedJobId, setSelectedJobId] = useState<number | null>(null);
  const [parseErrors, setParseErrors] = useState<string[]>([]);

  const jobsQuery = useQuery({
    queryKey: remoteMailboxKeys.autoAuthJobs('outlook'),
    queryFn: () => listRemoteAutoAuthJobs(30),
    enabled,
    refetchInterval: (query) => {
      const rows = query.state.data || [];
      return rows.some((job) => isRefreshJobActive(job.status)) ? 3000 : false;
    }
  });

  const jobs = useMemo(() => (Array.isArray(jobsQuery.data) ? jobsQuery.data : []), [jobsQuery.data]);

  useEffect(() => {
    if (!enabled) return;
    if (selectedJobId == null && jobs[0]) {
      setSelectedJobId(jobs[0].id);
      return;
    }
    if (selectedJobId != null && jobs.length > 0 && !jobs.some((j) => j.id === selectedJobId)) {
      setSelectedJobId(jobs[0]?.id ?? null);
    }
  }, [enabled, jobs, selectedJobId]);

  const detailQuery = useQuery({
    queryKey: remoteMailboxKeys.autoAuthJob('outlook', selectedJobId || 0),
    queryFn: () => getRemoteAutoAuthJob(selectedJobId!),
    enabled: enabled && Boolean(selectedJobId),
    refetchInterval: (query) => (isRefreshJobActive(query.state.data?.status) ? 2500 : false)
  });

  const selectedJob: RemoteAutoAuthJob | null =
    detailQuery.data || jobs.find((j) => j.id === selectedJobId) || null;

  // Worker upserts connections after enqueue; refresh list when a job leaves active state
  // or succeeded count grows.
  useEffect(() => {
    if (!enabled || !selectedJob) return;
    if (!isRefreshJobActive(selectedJob.status) || selectedJob.succeeded > 0) {
      void queryClient.invalidateQueries({ queryKey: ['remote-connections', 'outlook'] });
    }
  }, [enabled, queryClient, selectedJob?.id, selectedJob?.status, selectedJob?.succeeded]);

  const createMutation = useMutation({
    mutationFn: createRemoteAutoAuthJob,
    onSuccess: async (job) => {
      toast.success(`已入队 ${job.total} 个账号`);
      setText('');
      setParseErrors([]);
      setSelectedJobId(job.id);
      await queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.autoAuthJobs('outlook') });
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const stopMutation = useMutation({
    mutationFn: (jobId: number) => stopRemoteAutoAuthJob(jobId),
    onSuccess: async () => {
      toast.success('已请求停止');
      await queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.autoAuthJobs('outlook') });
      if (selectedJobId) {
        await queryClient.invalidateQueries({
          queryKey: remoteMailboxKeys.autoAuthJob('outlook', selectedJobId)
        });
      }
      await queryClient.invalidateQueries({ queryKey: ['remote-connections', 'outlook'] });
    },
    onError: (err: Error) => toast.error(err.message)
  });

  if (!enabled) {
    return null;
  }

  const onSubmit = () => {
    const { items, errors } = parseAutoAuthLines(text);
    setParseErrors(errors);
    if (errors.length > 0) {
      toast.error('解析失败，请检查格式');
      return;
    }
    if (items.length === 0) {
      toast.error('请输入至少一行 email----password');
      return;
    }
    if (items.length > 50) {
      toast.error('单次最多 50 条');
      return;
    }
    createMutation.mutate({ items, concurrency: 5 });
  };

  const skippedCount =
    selectedJob?.items?.filter((item) => item.status === 'skipped').length ??
    Math.max(0, (selectedJob?.total ?? 0) - (selectedJob?.succeeded ?? 0) - (selectedJob?.failed ?? 0));
  const progress = selectedJob
    ? refreshJobProgress({
        total: selectedJob.total,
        succeeded: selectedJob.succeeded,
        failed: selectedJob.failed + (isRefreshJobActive(selectedJob.status) ? 0 : skippedCount)
      }).percent
    : 0;

  return (
    <section className="remote-refresh-jobs" aria-label="Outlook 密码自动授权">
      <div className="remote-refresh-jobs-header">
        <div className="remote-refresh-jobs-title">
          <KeyRound size={14} aria-hidden />
          <span>密码自动授权</span>
        </div>
        <p className="muted text-sm" style={{ margin: 0 }}>
          每行 <code>邮箱----密码----client_id(可选)----代理(可选)</code>
          ；成功写入 Graph 连接（不落盘邮箱密码）。
        </p>
      </div>

      <div className="remote-refresh-jobs-body">
        <textarea
          className="input"
          rows={5}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={
            'user@outlook.com----password\nuser2@outlook.com----password--------socks5://127.0.0.1:1080'
          }
          spellCheck={false}
          autoComplete="off"
        />
        {parseErrors.length > 0 ? (
          <ul className="muted text-sm" style={{ margin: '0.5rem 0' }}>
            {parseErrors.slice(0, 5).map((err) => (
              <li key={err}>{err}</li>
            ))}
          </ul>
        ) : null}
        <div className="table-actions" style={{ marginTop: '0.5rem' }}>
          <Button size="sm" disabled={createMutation.isPending || !text.trim()} onClick={onSubmit}>
            {createMutation.isPending ? '入队中…' : '开始自动授权'}
          </Button>
        </div>

        <div className="remote-refresh-jobs-list" style={{ marginTop: '1rem' }}>
          <div className="remote-refresh-jobs-list-title">任务</div>
          {jobsQuery.isLoading ? <p className="muted text-sm">加载中…</p> : null}
          {jobs.length === 0 && !jobsQuery.isLoading ? (
            <p className="muted text-sm">暂无自动授权任务</p>
          ) : null}
          <ul className="remote-refresh-job-rows">
            {jobs.map((job) => (
              <li key={job.id}>
                <button
                  type="button"
                  className={`remote-refresh-job-row ${selectedJobId === job.id ? 'is-active' : ''}`}
                  onClick={() => setSelectedJobId(job.id)}
                >
                  <span>#{job.id}</span>
                  <Badge variant={statusVariant(job.status)}>{refreshJobStatusLabel(job.status)}</Badge>
                  <span className="muted text-sm">
                    {job.succeeded}/{job.total}
                    {job.failed ? ` · 失败 ${job.failed}` : ''}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>

        {selectedJob ? (
          <div className="remote-refresh-job-detail" style={{ marginTop: '0.75rem' }}>
            <div className="remote-refresh-jobs-header">
              <div>
                <strong>任务 #{selectedJob.id}</strong>{' '}
                <Badge variant={statusVariant(selectedJob.status)}>
                  {refreshJobStatusLabel(selectedJob.status)}
                </Badge>
              </div>
              {isRefreshJobStoppable(selectedJob.status) ? (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={stopMutation.isPending || selectedJob.stop_requested}
                  onClick={() => stopMutation.mutate(selectedJob.id)}
                >
                  <Square size={12} aria-hidden /> 停止
                </Button>
              ) : null}
            </div>
            <div
              className="remote-refresh-progress"
              aria-valuenow={progress}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div className="remote-refresh-progress-bar" style={{ width: `${progress}%` }} />
            </div>
            <p className="muted text-sm">
              成功 {selectedJob.succeeded} · 失败 {selectedJob.failed} · 共 {selectedJob.total} · 并发{' '}
              {selectedJob.concurrency}
            </p>
            {selectedJob.items && selectedJob.items.length > 0 ? (
              <ul className="remote-refresh-log-rows">
                {selectedJob.items.map((item) => (
                  <li key={item.id} className="remote-refresh-log-row">
                    <Badge variant={statusVariant(item.status)}>{item.status}</Badge>
                    <span>{item.email}</span>
                    {item.public_error ? (
                      <span className="muted text-sm">{item.public_error}</span>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}
