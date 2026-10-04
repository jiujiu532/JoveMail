import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { KeyRound, Square } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { Badge, Button } from '../../components/ui';
import { useText } from '../../locales';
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

export type AutoAuthParseErrorCode = 'needEmailPassword' | 'emailPasswordRequired';

export type AutoAuthParseError = {
  line: number;
  code: AutoAuthParseErrorCode;
};

/** Parse multi-line `email----password----client_id?----proxy?` rows.
 * Only `----` or tab are separators — never comma (passwords/proxies may contain `,`). */
export function parseAutoAuthLines(text: string): {
  items: CreateRemoteAutoAuthItemInput[];
  errors: AutoAuthParseError[];
} {
  const items: CreateRemoteAutoAuthItemInput[] = [];
  const errors: AutoAuthParseError[] = [];
  const rows = text.split(/\r?\n/);
  rows.forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const parts = (line.includes('----') ? line.split('----') : line.split('\t')).map((p) => p.trim());
    if (parts.length < 2) {
      errors.push({ line: index + 1, code: 'needEmailPassword' });
      return;
    }
    const [email, mailboxPassword, clientId, proxyUrl] = parts;
    if (!email || !mailboxPassword) {
      errors.push({ line: index + 1, code: 'emailPasswordRequired' });
      return;
    }
    const item: CreateRemoteAutoAuthItemInput = { email, mailbox_password: mailboxPassword };
    if (clientId) item.client_id = clientId;
    if (proxyUrl) item.proxy_url = proxyUrl;
    items.push(item);
  });
  return { items, errors };
}

function formatAutoAuthParseError(
  error: AutoAuthParseError,
  copy: { autoAuthNeedEmailPassword: string; autoAuthEmailPasswordRequired: string }
): string {
  const template =
    error.code === 'needEmailPassword' ? copy.autoAuthNeedEmailPassword : copy.autoAuthEmailPasswordRequired;
  return template.replace('{line}', String(error.line));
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
  const text = useText();
  const rm = text.remoteMailbox;
  const enabled = family === 'outlook';
  const queryClient = useQueryClient();
  const [lines, setLines] = useState('');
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
      toast.success(rm.autoAuthQueued.replace('{count}', String(job.total)));
      setLines('');
      setParseErrors([]);
      setSelectedJobId(job.id);
      await queryClient.invalidateQueries({ queryKey: remoteMailboxKeys.autoAuthJobs('outlook') });
    },
    onError: (err: Error) => toast.error(err.message)
  });

  const stopMutation = useMutation({
    mutationFn: (jobId: number) => stopRemoteAutoAuthJob(jobId),
    onSuccess: async () => {
      toast.success(rm.autoAuthStopRequested);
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
    const parsed = parseAutoAuthLines(lines);
    const mapped = parsed.errors.map((error) => formatAutoAuthParseError(error, rm));
    setParseErrors(mapped);
    if (parsed.errors.length > 0) {
      toast.error(rm.autoAuthParseFailed);
      return;
    }
    if (parsed.items.length === 0) {
      toast.error(rm.autoAuthNeedLine);
      return;
    }
    if (parsed.items.length > 50) {
      toast.error(rm.autoAuthMax);
      return;
    }
    createMutation.mutate({ items: parsed.items, concurrency: 5 });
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
  const jobStatusLabels = rm.refreshJobStatus;

  return (
    <section className="remote-refresh-jobs" aria-label={rm.autoAuthAria}>
      <div className="remote-refresh-jobs-header">
        <div className="remote-refresh-jobs-title">
          <KeyRound size={14} aria-hidden />
          <span>{rm.autoAuthTitle}</span>
        </div>
        <p className="muted text-sm" style={{ margin: 0 }}>
          {rm.autoAuthHint}
        </p>
      </div>

      <div className="remote-refresh-jobs-body">
        <textarea
          className="input"
          rows={5}
          value={lines}
          onChange={(e) => setLines(e.target.value)}
          placeholder={rm.autoAuthPlaceholder}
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
          <Button size="sm" disabled={createMutation.isPending || !lines.trim()} onClick={onSubmit}>
            {createMutation.isPending ? rm.autoAuthEnqueueing : rm.autoAuthStart}
          </Button>
        </div>

        <div className="remote-refresh-jobs-list" style={{ marginTop: '1rem' }}>
          <div className="remote-refresh-jobs-list-title">{rm.autoAuthJobs}</div>
          {jobsQuery.isLoading ? <p className="muted text-sm">{text.common.loading}</p> : null}
          {jobs.length === 0 && !jobsQuery.isLoading ? (
            <p className="muted text-sm">{rm.autoAuthEmpty}</p>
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
                  <Badge variant={statusVariant(job.status)}>
                    {refreshJobStatusLabel(job.status, jobStatusLabels)}
                  </Badge>
                  <span className="muted text-sm">
                    {job.succeeded}/{job.total}
                    {job.failed ? ` · ${rm.autoAuthFailedCount.replace('{count}', String(job.failed))}` : ''}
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
                <strong>{rm.autoAuthJobTitle.replace('{id}', String(selectedJob.id))}</strong>{' '}
                <Badge variant={statusVariant(selectedJob.status)}>
                  {refreshJobStatusLabel(selectedJob.status, jobStatusLabels)}
                </Badge>
              </div>
              {isRefreshJobStoppable(selectedJob.status) ? (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={stopMutation.isPending || selectedJob.stop_requested}
                  onClick={() => stopMutation.mutate(selectedJob.id)}
                >
                  <Square size={12} aria-hidden /> {rm.refreshStop}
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
              {rm.autoAuthSummary
                .replace('{ok}', String(selectedJob.succeeded))
                .replace('{fail}', String(selectedJob.failed))
                .replace('{total}', String(selectedJob.total))
                .replace('{concurrency}', String(selectedJob.concurrency))}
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
