import { useQueryClient } from '@tanstack/react-query';
import { Activity, Clock3, Loader2, Play, RefreshCw, Save, ShieldAlert } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useText } from '../../../locales';
import { relativeTime } from '../../../lib/display';
import { notifySuccess } from '../../../lib/feedback';
import { queryKeys } from '../../../lib/queryKeys';
import { useAppStore } from '../../../store';
import { useDirtyNavigationGuard } from '../../../hooks/useDirtyNavigationGuard';
import { useTableUrlState } from '../../../hooks/useTableUrlState';
import { DataTable, IconButton, InfoTip, PaginationControls } from '../../../components/shared';
import { Button, Switch } from '../../../components/ui';
import type { DomainCheckSettings } from '../../../types';
import { AdminPageFrame } from '../components/AdminPageFrame';
import { DomainCheckRunDialog } from '../components/DomainCheckRunDialog';
import { SeverityPill } from '../components/SeverityPill';
import {
  domainCheckDuration,
  domainCheckStatusLabel,
  domainCheckTriggerLabel,
  formFingerprint,
  isDirtyFromBaseline,
  queryErrorMessage,
  splitResolvers,
  toPositiveInt
} from '../utils/adminFormatting';
import {
  useDomainCheckRunsQuery,
  useDomainCheckSettingsQuery,
  useRunDomainCheckMutation,
  useSaveDomainCheckSettingsMutation
} from '../hooks/useAdminQueries';
import type { DomainCheckSettingsPayload } from '../services/adminService';

type DomainCheckSettingsForm = {
  enabled: boolean;
  interval_minutes: string;
  timeout_ms: string;
  max_concurrency: string;
  resolvers: string;
  check_inactive: boolean;
  failure_threshold: string;
  recovery_threshold: string;
};

const DEFAULT_SETTINGS_FORM: DomainCheckSettingsForm = {
  enabled: true,
  interval_minutes: '30',
  timeout_ms: '3500',
  max_concurrency: '5',
  resolvers: '1.1.1.1:53\n8.8.8.8:53\n223.5.5.5:53',
  check_inactive: false,
  failure_threshold: '2',
  recovery_threshold: '1'
};

export function AdminDnsPage() {
  const text = useText();
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const queryClient = useQueryClient();
  const dnsRunsUrlState = useTableUrlState({
    pageParam: 'dnsPage',
    pageSizeParam: 'dnsPageSize',
    pageSizeOptions: [10, 20, 50]
  });
  const domainCheckSettings = useDomainCheckSettingsQuery();
  const domainCheckRuns = useDomainCheckRunsQuery(dnsRunsUrlState.page, dnsRunsUrlState.pageSize);
  const saveButtonRef = useRef<HTMLButtonElement | null>(null);
  const runButtonRef = useRef<HTMLButtonElement | null>(null);
  const [detailRunId, setDetailRunId] = useState<number | null>(null);
  const [settingsForm, setSettingsForm] = useState<DomainCheckSettingsForm>(DEFAULT_SETTINGS_FORM);
  const settingsFormRef = useRef(settingsForm);
  const settingsBaselineRef = useRef('');

  useEffect(() => {
    settingsFormRef.current = settingsForm;
  }, [settingsForm]);

  useEffect(() => {
    const settings = domainCheckSettings.data;
    if (!settings) return;
    const nextForm = domainCheckSettingsFormFromSettings(settings);
    if (isDirtyFromBaseline(settingsFormRef.current, settingsBaselineRef.current)) return;
    settingsBaselineRef.current = formFingerprint(nextForm);
    setSettingsForm(nextForm);
  }, [domainCheckSettings.data]);

  const invalidateDnsQueries = () => {
    queryClient.invalidateQueries({ queryKey: queryKeys.admin.domainCheckSettings });
    queryClient.invalidateQueries({ queryKey: queryKeys.admin.domainCheckRunsRoot });
  };

  const saveSettings = useSaveDomainCheckSettingsMutation({
    onSuccess: (settings) => {
      const nextForm = domainCheckSettingsFormFromSettings(settings);
      settingsBaselineRef.current = formFingerprint(nextForm);
      setSettingsForm(nextForm);
      invalidateDnsQueries();
      queryClient.invalidateQueries({ queryKey: queryKeys.admin.auditLogsRoot });
      notifySuccess(text.admin.dnsCheck.saved, { origin: saveButtonRef.current });
    },
    onError: (error) => toast.error(error.message)
  });

  const runCheck = useRunDomainCheckMutation({
    onSuccess: (result) => {
      invalidateDnsQueries();
      queryClient.invalidateQueries({ queryKey: queryKeys.admin.domainHealthRoot });
      queryClient.invalidateQueries({ queryKey: queryKeys.admin.stats });
      notifySuccess(result.reused ? text.admin.dnsCheck.alreadyRunning : text.admin.dnsCheck.started, { origin: runButtonRef.current });
    },
    onError: (error) => toast.error(error.message)
  });

  const runRows = domainCheckRuns.data?.runs || domainCheckSettings.data?.recent_runs || [];
  const runsPage = domainCheckRuns.data;
  const lastRun = domainCheckSettings.data?.last_run;
  const hasRunningCheck = runRows.some((run) => run.status === 'running') || lastRun?.status === 'running';
  const isRefreshing = domainCheckSettings.isFetching || domainCheckRuns.isFetching;
  const hasSettingsChanges = isDirtyFromBaseline(settingsForm, settingsBaselineRef.current);
  useDirtyNavigationGuard(hasSettingsChanges && !saveSettings.isPending, text.oauth.unsaved_desc);

  const submitSettings = () => {
    const payload = settingsPayload(settingsForm);
    if (!payload) {
      toast.error(text.admin.validation.invalidNumber);
      return;
    }
    saveSettings.mutate(payload);
  };

  return (
    <AdminPageFrame title={text.page['admin-dns']}>
      <section className="panel admin-dns-workbench" id="admin-dns-check">
        <div className="admin-dns-workbench-head">
          <div className="admin-dns-head-meta">
            <h2>{text.admin.dnsCheck.title}</h2>
            <div className="admin-dns-status-pills">
              {lastRun ? (
                <span className="admin-toolbar-stat-chip">
                  <span
                    className={`admin-toolbar-stat-dot ${lastRun.status === 'failed' ? 'is-bad' : lastRun.status === 'running' ? 'is-warn' : 'is-ok'}`}
                    aria-hidden="true"
                  />
                  <span>{domainCheckStatusLabel(lastRun.status)}</span>
                  <span className="font-mono text-[var(--muted)]">{lastRun.checked}/{lastRun.total}</span>
                </span>
              ) : (
                <span className="admin-toolbar-stat-chip">{text.admin.dnsCheck.noRunsYet}</span>
              )}
              {domainCheckSettings.data?.next_run_at ? (
                <span className="admin-toolbar-stat-chip">
                  <Clock3 size={12} aria-hidden="true" />
                  <span>{text.admin.dnsCheck.nextRun} {relativeTime(domainCheckSettings.data.next_run_at)}</span>
                </span>
              ) : null}
            </div>
          </div>

          <div className="admin-dns-head-actions">
            <Button
              ref={saveButtonRef}
              size="sm"
              variant={hasSettingsChanges ? 'primary' : 'secondary'}
              type="button"
              onClick={submitSettings}
              disabled={saveSettings.isPending || domainCheckSettings.isError || !hasSettingsChanges}
              title={domainCheckSettings.isError ? text.admin.dnsCheck.settingsError : !hasSettingsChanges ? text.admin.dnsCheck.saved : undefined}
              aria-label={text.admin.dnsCheck.save}
              aria-busy={saveSettings.isPending ? 'true' : undefined}
              leadingIcon={saveSettings.isPending ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
            >
              {text.admin.dnsCheck.save}
            </Button>
            <Button
              ref={runButtonRef}
              size="sm"
              variant={hasSettingsChanges ? 'secondary' : 'primary'}
              type="button"
              onClick={() => runCheck.mutate()}
              disabled={runCheck.isPending || hasRunningCheck}
              aria-label={text.admin.dnsCheck.run}
              aria-busy={runCheck.isPending ? 'true' : undefined}
              leadingIcon={runCheck.isPending ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
            >
              {text.admin.dnsCheck.run}
            </Button>
            <IconButton
              title={text.admin.refresh}
              onClick={invalidateDnsQueries}
              disabled={isRefreshing}
              className={isRefreshing ? 'is-pending' : ''}
            >
              <RefreshCw size={15} />
            </IconButton>
          </div>
        </div>

        {domainCheckSettings.isError && (
          <div className="admin-risk admin-risk-warning" role="alert" style={{ margin: '0.85rem 1.1rem 0' }}>
            <ShieldAlert size={16} />
            <span><small>{queryErrorMessage(domainCheckSettings.error, text.admin.dnsCheck.settingsError)}</small></span>
            <button className="btn-ghost btn-sm" type="button" onClick={() => domainCheckSettings.refetch()} disabled={domainCheckSettings.isFetching}>
              {text.common.retry}
            </button>
          </div>
        )}

        <div className="admin-dns-grid admin-dns-workbench-body">
          <div className="admin-dns-settings" aria-busy={domainCheckSettings.isLoading ? 'true' : undefined}>
            <div className="admin-dns-toggle-strip">
              <div className="toggle-row">
                <span className="toggle-row-label">
                  {text.admin.dnsCheck.enabled}
                  <InfoTip text={text.admin.dnsCheck.enabledDesc} />
                </span>
                <Switch
                  size="sm"
                  checked={settingsForm.enabled}
                  onCheckedChange={(checked) => setSettingsForm((current) => ({ ...current, enabled: checked }))}
                  aria-label={text.admin.dnsCheck.enabled}
                />
              </div>
              <div className="toggle-row">
                <span className="toggle-row-label">
                  {text.admin.dnsCheck.checkInactive}
                  <InfoTip text={text.admin.dnsCheck.checkInactiveDesc} />
                </span>
                <Switch
                  size="sm"
                  checked={settingsForm.check_inactive}
                  onCheckedChange={(checked) => setSettingsForm((current) => ({ ...current, check_inactive: checked }))}
                  aria-label={text.admin.dnsCheck.checkInactive}
                />
              </div>
            </div>

            <div className="dns-form-row">
              <label className="dns-form-field">
                <span className="dns-field-label">
                  {text.admin.dnsCheck.interval}
                  <InfoTip text={text.admin.dnsCheck.intervalDesc} />
                </span>
                <input className="input" type="number" min="1" value={settingsForm.interval_minutes} onChange={(event) => setSettingsForm((current) => ({ ...current, interval_minutes: event.target.value }))} />
              </label>
              <label className="dns-form-field">
                <span className="dns-field-label">
                  {text.admin.dnsCheck.timeout}
                  <InfoTip text={text.admin.dnsCheck.timeoutDesc} />
                </span>
                <input className="input" type="number" min="500" value={settingsForm.timeout_ms} onChange={(event) => setSettingsForm((current) => ({ ...current, timeout_ms: event.target.value }))} />
              </label>
            </div>

            <div className="dns-form-row">
              <label className="dns-form-field">
                <span className="dns-field-label">
                  {text.admin.dnsCheck.failureThreshold}
                  <InfoTip text={text.admin.dnsCheck.failureThresholdDesc} />
                </span>
                <input className="input" type="number" min="1" value={settingsForm.failure_threshold} onChange={(event) => setSettingsForm((current) => ({ ...current, failure_threshold: event.target.value }))} />
              </label>
              <label className="dns-form-field">
                <span className="dns-field-label">
                  {text.admin.dnsCheck.recoveryThreshold}
                  <InfoTip text={text.admin.dnsCheck.recoveryThresholdDesc} />
                </span>
                <input className="input" type="number" min="1" value={settingsForm.recovery_threshold} onChange={(event) => setSettingsForm((current) => ({ ...current, recovery_threshold: event.target.value }))} />
              </label>
            </div>

            <label className="dns-form-field">
              <span className="dns-field-label">
                {text.admin.dnsCheck.concurrency}
                <InfoTip text={text.admin.dnsCheck.concurrencyDesc} />
              </span>
              <input className="input" type="number" min="1" value={settingsForm.max_concurrency} onChange={(event) => setSettingsForm((current) => ({ ...current, max_concurrency: event.target.value }))} />
            </label>

            <label className="dns-form-field">
              <span className="dns-field-label">
                {text.admin.dnsCheck.resolvers}
                <InfoTip text={text.admin.dnsCheck.resolversDesc} />
              </span>
              <textarea className="input-textarea font-mono text-xs" rows={4} value={settingsForm.resolvers} onChange={(event) => setSettingsForm((current) => ({ ...current, resolvers: event.target.value }))} />
            </label>
          </div>

          <div className="admin-dns-runs">
            <DataTable
              ariaLabel={text.admin.dnsCheck.title}
              density="compact"
              emptyLabel={text.admin.dnsCheck.empty}
              emptyTone="neutral"
              emptyIcon={<Activity size={18} strokeWidth={1.65} />}
              emptyDescription={
                isZh
                  ? '点击上方「立即检测」或等待定时巡检即可生成记录。'
                  : 'Click "Run now" above or wait for the scheduled check to generate records.'
              }
              loading={domainCheckRuns.isLoading}
              loadingLabel={text.common.loading}
              error={domainCheckRuns.isError}
              errorLabel={queryErrorMessage(domainCheckRuns.error, text.admin.dnsCheck.empty)}
              retryLabel={text.common.retry}
              onRetry={() => domainCheckRuns.refetch()}
              retryPending={domainCheckRuns.isFetching}
              columns={[
                { key: 'started-at', header: text.admin.dnsCheck.colTime, minWidth: '8rem' },
                { key: 'trigger', header: text.admin.dnsCheck.colTrigger, width: '7rem' },
                { key: 'status', header: text.admin.dnsCheck.colStatus, align: 'center', width: '7rem' },
                { key: 'progress', header: text.admin.dnsCheck.colProgress, align: 'center', width: '7rem' },
                { key: 'passed', header: text.admin.dnsCheck.colPassed, align: 'right', width: '5.5rem' },
                { key: 'failed', header: text.admin.dnsCheck.colFailed, align: 'right', width: '5.5rem' },
                { key: 'duration', header: text.admin.dnsCheck.colDuration, align: 'right', width: '6rem' }
              ]}
              rows={runRows.map((run) => ({
                key: run.id,
                cells: [
                  <button
                    className="btn-ghost btn-sm"
                    type="button"
                    aria-label={`${isZh ? '查看巡检详情' : 'View check details'} #${run.id}`}
                    onClick={() => setDetailRunId(run.id)}
                  >
                    {relativeTime(run.started_at)} · {isZh ? '详情' : 'Details'}
                  </button>,
                  domainCheckTriggerLabel(run.trigger),
                  <SeverityPill severity={run.status === 'failed' ? 'critical' : run.status === 'running' ? 'warning' : 'ok'}>{domainCheckStatusLabel(run.status)}</SeverityPill>,
                  <span className="font-mono tabular-nums">{run.checked}/{run.total}</span>,
                  <span className="font-mono tabular-nums">{run.passed}</span>,
                  <span className="font-mono tabular-nums">{run.failed}</span>,
                  <span className="font-mono tabular-nums">{domainCheckDuration(run)}</span>
                ]
              }))}
            />
            <div className="admin-dns-runs-pager">
              <PaginationControls
                page={runsPage?.page || dnsRunsUrlState.page}
                totalPages={runsPage?.total_pages || 1}
                totalItems={runsPage?.total}
                onPageChange={dnsRunsUrlState.setPage}
                rowsPerPage={dnsRunsUrlState.pageSize}
                rowsPerPageOptions={[10, 20, 50]}
                onRowsPerPageChange={dnsRunsUrlState.setPageSize}
                rowsPerPageLabel={text.common.rowsPerPage}
              />
            </div>
          </div>
        </div>
      </section>
      {detailRunId !== null && (
        <DomainCheckRunDialog key={detailRunId} runId={detailRunId} onClose={() => setDetailRunId(null)} />
      )}
    </AdminPageFrame>
  );
}

function domainCheckSettingsFormFromSettings(settings: DomainCheckSettings): DomainCheckSettingsForm {
  return {
    enabled: settings.enabled,
    interval_minutes: String(settings.interval_minutes),
    timeout_ms: String(settings.timeout_ms),
    max_concurrency: String(settings.max_concurrency),
    resolvers: (settings.resolvers || []).join('\n'),
    check_inactive: settings.check_inactive,
    failure_threshold: String(settings.failure_threshold),
    recovery_threshold: String(settings.recovery_threshold)
  };
}

function settingsPayload(form: DomainCheckSettingsForm): DomainCheckSettingsPayload | null {
  const keys = ['interval_minutes', 'timeout_ms', 'max_concurrency', 'failure_threshold', 'recovery_threshold'] as const;
  const allValid = keys.every((key) => {
    const parsed = Number.parseInt(form[key], 10);
    return Number.isFinite(parsed) && parsed > 0;
  });
  if (!allValid) return null;
  return {
    enabled: form.enabled,
    interval_minutes: toPositiveInt(form.interval_minutes, 30),
    timeout_ms: toPositiveInt(form.timeout_ms, 3500),
    max_concurrency: toPositiveInt(form.max_concurrency, 5),
    resolvers: splitResolvers(form.resolvers),
    check_inactive: form.check_inactive,
    failure_threshold: toPositiveInt(form.failure_threshold, 2),
    recovery_threshold: toPositiveInt(form.recovery_threshold, 1)
  };
}
