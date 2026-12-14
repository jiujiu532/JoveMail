import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, Eraser, Inbox, KeyRound, Play, ShieldCheck, Square } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import '../../styles/auto-auth-jobs.css';
import { InfoTip } from '../../components/shared';
import { Badge, Button } from '../../components/ui';
import { useText } from '../../locales';
import { useAppStore } from '../../store';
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

const MAX_AUTO_AUTH_ROWS = 50;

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

/** 统计非空且非 `#` 注释的有效行数，供实时计数胶囊使用。 */
function countEffectiveLines(text: string): number {
  if (!text) return 0;
  let count = 0;
  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (trimmed && !trimmed.startsWith('#')) count += 1;
  }
  return count;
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

function itemStatusLabel(
  status: string,
  jobLabels: Record<string, string>,
  logLabels: Record<string, string>
): string {
  if (status === 'succeeded' || status === 'success') return logLabels.success || status;
  if (status === 'failed' || status === 'error') return jobLabels.failed || logLabels.error || status;
  if (status === 'skipped') return logLabels.skipped || status;
  if (status === 'running') return jobLabels.running || status;
  if (status === 'pending') return jobLabels.pending || status;
  if (status === 'stopped') return jobLabels.stopped || status;
  return status;
}

function formatTime(value?: string): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}

export function AutoAuthJobsPanel({ family }: Props) {
  const text = useText();
  const language = useAppStore((state) => state.language);
  const isZh = language === 'zh-CN';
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
  const selectedJobKeyId = selectedJob?.id;
  const selectedJobStatus = selectedJob?.status;
  const selectedJobSucceeded = selectedJob?.succeeded ?? 0;

  // Worker 入队后会写入连接；任务结束或成功数增长时刷新 Outlook 连接列表。
  useEffect(() => {
    if (!enabled || !selectedJobKeyId) return;
    if (!isRefreshJobActive(selectedJobStatus) || selectedJobSucceeded > 0) {
      void queryClient.invalidateQueries({ queryKey: ['remote-connections', 'outlook'] });
    }
  }, [enabled, queryClient, selectedJobKeyId, selectedJobStatus, selectedJobSucceeded]);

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

  const effectiveRowCount = useMemo(() => countEffectiveLines(lines), [lines]);
  const isOverLimit = effectiveRowCount > MAX_AUTO_AUTH_ROWS;
  const hasActiveJob = useMemo(() => jobs.some((job) => isRefreshJobActive(job.status)), [jobs]);

  if (!enabled) {
    return null;
  }

  const uiCopy = isZh
    ? {
        rowUnit: '行',
        tokenEmail: '邮箱',
        tokenPassword: '密码',
        tokenClientId: 'client_id (可选)',
        tokenProxy: '代理 (可选)',
        formatNote: '支持 ---- 或 Tab 分隔 · # 开头注释行忽略',
        safetyNote: '密码仅用于当次换取 Graph 刷新令牌，不落盘 · 单批上限 50 行',
        overLimitNote: `已超出单批上限（当前 ${effectiveRowCount} 行，最多 ${MAX_AUTO_AUTH_ROWS} 行）`,
        clear: '清空',
        errorTitle: '格式校验未通过，请修正以下行：',
        errorMore: (count: number) => `其余 ${count} 条错误已省略`,
        liveRunning: '后台执行中',
        emptyDesc: '在上方粘贴 Outlook 账号并点击开始自动授权后，这里将实时展示队列进度与逐条脱敏结果。',
        itemsLabel: '账号执行明细',
        editorLabel: '批量密码自动授权输入列表'
      }
    : {
        rowUnit: 'rows',
        tokenEmail: 'email',
        tokenPassword: 'password',
        tokenClientId: 'client_id (optional)',
        tokenProxy: 'proxy (optional)',
        formatNote: 'Separated by ---- or Tab · # comment lines ignored',
        safetyNote: 'Passwords are exchanged in memory only and never stored · max 50 rows per batch',
        overLimitNote: `Batch limit exceeded (${effectiveRowCount} / ${MAX_AUTO_AUTH_ROWS} rows)`,
        clear: 'Clear',
        errorTitle: 'Format check failed. Fix the rows below:',
        errorMore: (count: number) => `${count} more errors omitted`,
        liveRunning: 'Running in background',
        emptyDesc: 'Paste Outlook credentials above and start auto-auth to track live progress and sanitized per-account results here.',
        itemsLabel: 'Account results',
        editorLabel: 'Batch password auto-auth accounts'
      };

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
    if (parsed.items.length > MAX_AUTO_AUTH_ROWS) {
      toast.error(rm.autoAuthMax);
      return;
    }
    createMutation.mutate({ items: parsed.items, concurrency: 5 });
  };

  const onClear = () => {
    setLines('');
    setParseErrors([]);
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
  const logStatusLabels = rm.refreshLogStatus;
  const hiddenErrorCount = Math.max(0, parseErrors.length - 5);

  return (
    <section className="auto-auth" aria-label={rm.autoAuthAria}>
      {/* 分区 1：批量提交区 */}
      <div className="auto-auth-composer">
        <div className="auto-auth-header">
          <div className="auto-auth-heading">
            <span className="auto-auth-icon-badge" aria-hidden="true">
              <KeyRound size={16} />
            </span>
            <div className="auto-auth-title-group">
              <h3 className="auto-auth-title page-title-with-tip">
                <span>{rm.autoAuthTitle}</span>
                <InfoTip wide text={rm.autoAuthHint} />
              </h3>
            </div>
          </div>
          <span
            className={`auto-auth-counter ${isOverLimit ? 'is-over' : effectiveRowCount > 0 ? 'is-active' : ''}`}
            aria-live="polite"
          >
            {effectiveRowCount} / {MAX_AUTO_AUTH_ROWS} {uiCopy.rowUnit}
          </span>
        </div>

        {/* 格式速览条 */}
        <div className="auto-auth-format-bar">
          <div className="auto-auth-format-tokens" aria-hidden="true">
            <code className="auto-auth-token is-required">{uiCopy.tokenEmail}</code>
            <span className="auto-auth-sep">----</span>
            <code className="auto-auth-token is-required">{uiCopy.tokenPassword}</code>
            <span className="auto-auth-sep">----</span>
            <code className="auto-auth-token is-optional">{uiCopy.tokenClientId}</code>
            <span className="auto-auth-sep">----</span>
            <code className="auto-auth-token is-optional">{uiCopy.tokenProxy}</code>
          </div>
          <span className="auto-auth-format-note">{uiCopy.formatNote}</span>
        </div>

        {/* 全宽等宽编辑区 */}
        <div className="auto-auth-editor-wrap">
          <textarea
            className={`auto-auth-textarea ${parseErrors.length > 0 || isOverLimit ? 'is-invalid' : ''}`}
            rows={5}
            value={lines}
            aria-label={uiCopy.editorLabel}
            aria-invalid={parseErrors.length > 0 || isOverLimit}
            onChange={(event) => {
              setLines(event.target.value);
              if (parseErrors.length > 0) setParseErrors([]);
            }}
            placeholder={rm.autoAuthPlaceholder}
            spellCheck={false}
            autoComplete="off"
          />
        </div>

        {/* 校验错误结构化卡片 */}
        {parseErrors.length > 0 ? (
          <div className="auto-auth-errors" role="alert">
            <div className="auto-auth-errors-head">
              <AlertCircle size={15} aria-hidden="true" />
              <span>{uiCopy.errorTitle}</span>
            </div>
            <ul className="auto-auth-errors-list">
              {parseErrors.slice(0, 5).map((err) => (
                <li key={err}>{err}</li>
              ))}
            </ul>
            {hiddenErrorCount > 0 ? (
              <p className="auto-auth-errors-more">{uiCopy.errorMore(hiddenErrorCount)}</p>
            ) : null}
          </div>
        ) : null}

        {/* 底部操作栏 */}
        <div className="auto-auth-footer">
          <span className={`auto-auth-safety-note ${isOverLimit ? 'is-over' : ''}`}>
            {isOverLimit ? <AlertCircle size={14} aria-hidden="true" /> : <ShieldCheck size={14} aria-hidden="true" />}
            <span>{isOverLimit ? uiCopy.overLimitNote : uiCopy.safetyNote}</span>
          </span>
          <div className="auto-auth-actions">
            <Button
              variant="ghost"
              size="md"
              className="auto-auth-action-btn"
              leadingIcon={<Eraser size={14} aria-hidden="true" />}
              disabled={!lines && parseErrors.length === 0}
              onClick={onClear}
            >
              {uiCopy.clear}
            </Button>
            <Button
              variant="primary"
              size="md"
              className="auto-auth-action-btn"
              leadingIcon={<Play size={14} aria-hidden="true" />}
              loading={createMutation.isPending}
              disabled={createMutation.isPending || !lines.trim() || isOverLimit}
              onClick={onSubmit}
            >
              {createMutation.isPending ? rm.autoAuthEnqueueing : rm.autoAuthStart}
            </Button>
          </div>
        </div>
      </div>

      {/* 分区 2：任务队列与执行详情区 */}
      <div className="auto-auth-workspace">
        <div className="auto-auth-workspace-head">
          <div className="auto-auth-workspace-title-row">
            <h4 className="auto-auth-workspace-title">{rm.autoAuthJobs}</h4>
            <span className="auto-auth-workspace-count">{jobs.length}</span>
          </div>
          {hasActiveJob ? (
            <span className="auto-auth-live-pill" role="status">
              <span className="auto-auth-live-dot" aria-hidden="true" />
              <span>{uiCopy.liveRunning}</span>
            </span>
          ) : null}
        </div>

        {jobsQuery.isLoading && jobs.length === 0 ? (
          <div className="auto-auth-skeleton" aria-label={text.common.loading}>
            <div className="auto-auth-skeleton-bar is-short" />
            <div className="auto-auth-skeleton-bar" />
          </div>
        ) : jobs.length === 0 ? (
          <div className="auto-auth-empty">
            <span className="auto-auth-empty-icon" aria-hidden="true">
              <Inbox size={18} />
            </span>
            <p className="auto-auth-empty-title">{rm.autoAuthEmpty}</p>
            <p className="auto-auth-empty-desc">{uiCopy.emptyDesc}</p>
          </div>
        ) : (
          <div className="auto-auth-split">
            <ul className="auto-auth-job-list" role="tablist" aria-label={rm.autoAuthJobs}>
              {jobs.map((job) => {
                const isSelected = selectedJobId === job.id;
                const jobPercent = refreshJobProgress({
                  total: job.total,
                  succeeded: job.succeeded,
                  failed: job.failed
                }).percent;
                return (
                  <li key={job.id}>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={isSelected}
                      className={`auto-auth-job-item ${isSelected ? 'is-active' : ''}`}
                      onClick={() => setSelectedJobId(job.id)}
                    >
                      <div className="auto-auth-job-item-top">
                        <span className="auto-auth-job-id">#{job.id}</span>
                        <Badge size="sm" variant={statusVariant(job.status)}>
                          {refreshJobStatusLabel(job.status, jobStatusLabels)}
                        </Badge>
                      </div>
                      <div className="auto-auth-job-mini-track" aria-hidden="true">
                        <div className="auto-auth-job-mini-fill" style={{ width: `${jobPercent}%` }} />
                      </div>
                      <div className="auto-auth-job-item-meta">
                        <span>
                          {job.succeeded}/{job.total}
                        </span>
                        {job.failed ? (
                          <span className="auto-auth-job-failed">
                            {rm.autoAuthFailedCount.replace('{count}', String(job.failed))}
                          </span>
                        ) : null}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>

            {selectedJob ? (
              <div className="auto-auth-detail" role="tabpanel" aria-label={rm.autoAuthJobTitle.replace('{id}', String(selectedJob.id))}>
                <div className="auto-auth-detail-head">
                  <div className="auto-auth-detail-heading">
                    <div className="auto-auth-detail-title-row">
                      <strong className="auto-auth-detail-title">
                        {rm.autoAuthJobTitle.replace('{id}', String(selectedJob.id))}
                      </strong>
                      <Badge size="sm" variant={statusVariant(selectedJob.status)}>
                        {refreshJobStatusLabel(selectedJob.status, jobStatusLabels)}
                      </Badge>
                    </div>
                    {selectedJob.started_at || selectedJob.finished_at ? (
                      <div className="auto-auth-detail-time">
                        {selectedJob.started_at
                          ? rm.refreshStarted.replace('{time}', formatTime(selectedJob.started_at))
                          : ''}
                        {selectedJob.started_at && selectedJob.finished_at ? ' · ' : ''}
                        {selectedJob.finished_at
                          ? rm.refreshFinished.replace('{time}', formatTime(selectedJob.finished_at))
                          : ''}
                      </div>
                    ) : null}
                  </div>
                  {isRefreshJobStoppable(selectedJob.status) ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      leadingIcon={<Square size={12} aria-hidden="true" />}
                      disabled={stopMutation.isPending || selectedJob.stop_requested}
                      onClick={() => stopMutation.mutate(selectedJob.id)}
                    >
                      {selectedJob.stop_requested ? rm.refreshStopping : rm.refreshStop}
                    </Button>
                  ) : null}
                </div>

                <div className="auto-auth-progress-block">
                  <div
                    className="auto-auth-progress-track"
                    role="progressbar"
                    aria-label={rm.refreshJobProgressAria}
                    aria-valuenow={progress}
                    aria-valuemin={0}
                    aria-valuemax={100}
                  >
                    <div className="auto-auth-progress-fill" style={{ width: `${progress}%` }} />
                  </div>
                  <div className="auto-auth-progress-meta">
                    <p className="auto-auth-progress-summary">
                      {rm.autoAuthSummary
                        .replace('{ok}', String(selectedJob.succeeded))
                        .replace('{fail}', String(selectedJob.failed))
                        .replace('{total}', String(selectedJob.total))
                        .replace('{concurrency}', String(selectedJob.concurrency))}
                    </p>
                    <span className="auto-auth-progress-percent">{progress}%</span>
                  </div>
                </div>

                {selectedJob.items && selectedJob.items.length > 0 ? (
                  <div className="auto-auth-items-wrap">
                    <span className="auto-auth-items-label">
                      {uiCopy.itemsLabel} ({selectedJob.items.length})
                    </span>
                    <ul className="auto-auth-items">
                      {selectedJob.items.map((item) => (
                        <li key={item.id} className="auto-auth-item-row">
                          <span className="auto-auth-item-email" title={item.email}>
                            {item.email}
                          </span>
                          <Badge size="sm" variant={statusVariant(item.status)}>
                            {itemStatusLabel(item.status, jobStatusLabels, logStatusLabels)}
                          </Badge>
                          {item.public_error ? (
                            <span className="auto-auth-item-error">{item.public_error}</span>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        )}
      </div>
    </section>
  );
}
