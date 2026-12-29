import { useQueryClient } from '@tanstack/react-query';
import { Activity, Check, ChevronRight, Clock3, Loader2, Play, RefreshCw, RotateCcw, Save, Server, ShieldAlert, SlidersHorizontal } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useText } from '../../../locales';
import { relativeTime } from '../../../lib/display';
import { notifySuccess } from '../../../lib/feedback';
import { queryKeys } from '../../../lib/queryKeys';
import { useAppStore } from '../../../store';
import { useDirtyNavigationGuard } from '../../../hooks/useDirtyNavigationGuard';
import { useTableUrlState } from '../../../hooks/useTableUrlState';
import { DataTable, IconButton, PaginationControls, SearchScopeNotice } from '../../../components/shared';
import { Button, Switch } from '../../../components/ui';
import '../../../styles/automation.css';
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

const DNS_PRESETS: Array<{
  key: 'balanced' | 'strict';
  labelZh: string;
  labelEn: string;
  values: Partial<DomainCheckSettingsForm>;
}> = [
  {
    key: 'balanced',
    labelZh: '推荐均衡',
    labelEn: 'Balanced',
    values: {
      enabled: true,
      interval_minutes: '30',
      timeout_ms: '3500',
      failure_threshold: '2',
      recovery_threshold: '1',
      max_concurrency: '5'
    }
  },
  {
    key: 'strict',
    labelZh: '高频严检',
    labelEn: 'Frequent',
    values: {
      enabled: true,
      interval_minutes: '10',
      timeout_ms: '3000',
      failure_threshold: '2',
      recovery_threshold: '2',
      max_concurrency: '10'
    }
  }
];

const PUBLIC_DNS_NODES = [
  { label: 'Cloudflare', addr: '1.1.1.1:53' },
  { label: 'Google', addr: '8.8.8.8:53' },
  { label: '阿里 DNS', addr: '223.5.5.5:53' },
  { label: '腾讯 DNS', addr: '119.29.29.29:53' }
] as const;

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
      // 立即同步回写包含新 version 的巡检配置，避免连续保存时命中缓存旧版本导致 409。
      queryClient.setQueryData(queryKeys.admin.domainCheckSettings, settings);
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

  const activeResolvers = useMemo(() => splitResolvers(settingsForm.resolvers), [settingsForm.resolvers]);
  const timeoutSec = useMemo(() => {
    const ms = Number.parseInt(settingsForm.timeout_ms, 10);
    if (!Number.isFinite(ms) || ms <= 0) return '—';
    return `${(ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 1)}s`;
  }, [settingsForm.timeout_ms]);

  const strategySummary = useMemo(() => {
    const interval = settingsForm.interval_minutes || '—';
    const failCount = settingsForm.failure_threshold || '—';
    const recoverCount = settingsForm.recovery_threshold || '—';
    const concurrency = settingsForm.max_concurrency || '—';
    if (!settingsForm.enabled) {
      return isZh
        ? '当前已暂停定时自动巡检，仅在你点击右侧「立即检测」时手动检查域名 MX 解析。'
        : 'Scheduled DNS checks are paused. Domains are checked only when you click "Run now".';
    }
    return isZh
      ? `每 ${interval} 分钟自动巡检一次（超时 ${timeoutSec}、并发 ${concurrency}）；连续失败 ${failCount} 次标为异常，连续成功 ${recoverCount} 次自动恢复。`
      : `Checks every ${interval} min (timeout ${timeoutSec}, concurrency ${concurrency}). Marks failed after ${failCount} consecutive failures and recovers after ${recoverCount} pass(es).`;
  }, [isZh, settingsForm.enabled, settingsForm.failure_threshold, settingsForm.interval_minutes, settingsForm.max_concurrency, settingsForm.recovery_threshold, timeoutSec]);

  const toggleResolverNode = (addr: string) => {
    setSettingsForm((current) => {
      const list = splitResolvers(current.resolvers);
      const next = list.includes(addr) ? list.filter((item) => item !== addr) : [...list, addr];
      return { ...current, resolvers: next.join('\n') };
    });
  };

  const resetFormToSaved = () => {
    const settings = domainCheckSettings.data;
    if (!settings) return;
    const baseline = domainCheckSettingsFormFromSettings(settings);
    settingsBaselineRef.current = formFingerprint(baseline);
    setSettingsForm(baseline);
  };

  const submitSettings = () => {
    const payload = settingsPayload(settingsForm);
    if (!payload) {
      toast.error(text.admin.validation.invalidNumber);
      return;
    }
    saveSettings.mutate({
      ...payload,
      expected_version: domainCheckSettings.data?.version ?? 1
    });
  };

  return (
    <AdminPageFrame title={text.page['admin-dns']}>
      {domainCheckSettings.isError && (
        <div className="admin-risk admin-risk-warning" role="alert" style={{ marginBottom: '0.85rem' }}>
          <ShieldAlert size={16} />
          <span><small>{queryErrorMessage(domainCheckSettings.error, text.admin.dnsCheck.settingsError)}</small></span>
          <button className="btn-ghost btn-sm" type="button" onClick={() => domainCheckSettings.refetch()} disabled={domainCheckSettings.isFetching}>
            {text.common.retry}
          </button>
        </div>
      )}

      <div className="admin-dns-split" id="admin-dns-check">
        {/* 左侧独立卡片：巡检策略设置（人话说明 + 预设 + 分组 + 专属保存） */}
        <section className="panel admin-dns-card admin-dns-settings-card" aria-busy={domainCheckSettings.isLoading ? 'true' : undefined}>
          <header className="admin-dns-card-head">
            <div className="admin-dns-card-title-group">
              <span className="admin-dns-card-icon" aria-hidden="true">
                <SlidersHorizontal size={15} />
              </span>
              <div>
                <h2>{isZh ? '巡检策略设置' : 'Check policy'}</h2>
                <p>{isZh ? '配置巡检频率、容错阈值与解析节点' : 'Configure schedule, thresholds, and DNS resolvers'}</p>
              </div>
            </div>
            <div className="admin-dns-head-actions">
              {hasSettingsChanges ? (
                <IconButton
                  title={isZh ? '放弃未保存更改' : 'Discard changes'}
                  ariaLabel={isZh ? '放弃未保存更改' : 'Discard changes'}
                  onClick={resetFormToSaved}
                  disabled={saveSettings.isPending}
                >
                  <RotateCcw size={14} />
                </IconButton>
              ) : null}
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
            </div>
          </header>

          <div className="admin-dns-card-body">
            {/* 实时人话策略摘要 + 快捷预设 */}
            <div className="admin-dns-summary-box">
              <p className="admin-dns-summary-text">{strategySummary}</p>
              <div className="admin-dns-preset-row">
                <span className="admin-dns-preset-label">{isZh ? '快捷预设：' : 'Presets:'}</span>
                {DNS_PRESETS.map((preset) => (
                  <button
                    key={preset.key}
                    type="button"
                    className="admin-dns-preset-chip"
                    disabled={saveSettings.isPending}
                    onClick={() => setSettingsForm((current) => ({ ...current, ...preset.values }))}
                  >
                    {isZh ? preset.labelZh : preset.labelEn}
                  </button>
                ))}
              </div>
            </div>

            {/* 分节 1：基础开关 */}
            <div className="admin-dns-toggle-strip">
              <div className="admin-dns-toggle-item">
                <div className="admin-dns-toggle-copy">
                  <strong>{isZh ? '开启定时自动巡检' : text.admin.dnsCheck.enabled}</strong>
                  <span>{isZh ? '按下方间隔自动扫描全站域名 MX 解析记录' : text.admin.dnsCheck.enabledDesc}</span>
                </div>
                <Switch
                  size="sm"
                  checked={settingsForm.enabled}
                  onCheckedChange={(checked) => setSettingsForm((current) => ({ ...current, enabled: checked }))}
                  aria-label={text.admin.dnsCheck.enabled}
                />
              </div>
              <div className="admin-dns-toggle-item">
                <div className="admin-dns-toggle-copy">
                  <strong>{isZh ? '一并检测停用域名' : text.admin.dnsCheck.checkInactive}</strong>
                  <span>{isZh ? '开启后已停用或暂不可用的域名也会纳入巡检' : text.admin.dnsCheck.checkInactiveDesc}</span>
                </div>
                <Switch
                  size="sm"
                  checked={settingsForm.check_inactive}
                  onCheckedChange={(checked) => setSettingsForm((current) => ({ ...current, check_inactive: checked }))}
                  aria-label={text.admin.dnsCheck.checkInactive}
                />
              </div>
            </div>

            {/* 分节 2：频率与容错阈值 */}
            <div className="admin-dns-subsection">
              <div className="admin-dns-subsection-head">
                <h3>{isZh ? '频率与容错阈值' : 'Schedule & thresholds'}</h3>
              </div>
              <div className="admin-dns-fields-grid">
                <label className="dns-form-field">
                  <span className="dns-field-label">
                    {isZh ? '巡检间隔' : text.admin.dnsCheck.interval}
                    <span className="dns-field-unit">{isZh ? '分钟' : 'min'}</span>
                  </span>
                  <input
                    className="input"
                    type="number"
                    min="1"
                    value={settingsForm.interval_minutes}
                    onChange={(event) => setSettingsForm((current) => ({ ...current, interval_minutes: event.target.value }))}
                  />
                  <span className="dns-field-hint">{isZh ? '每隔多久自动跑一轮' : 'Interval between automatic runs'}</span>
                </label>

                <label className="dns-form-field">
                  <span className="dns-field-label">
                    {isZh ? '单次超时' : text.admin.dnsCheck.timeout}
                    <span className="dns-field-unit">ms ≈ {timeoutSec}</span>
                  </span>
                  <input
                    className="input"
                    type="number"
                    min="500"
                    step="500"
                    value={settingsForm.timeout_ms}
                    onChange={(event) => setSettingsForm((current) => ({ ...current, timeout_ms: event.target.value }))}
                  />
                  <span className="dns-field-hint">{isZh ? '单个域名最长等待时间' : 'Max wait per domain lookup'}</span>
                </label>

                <label className="dns-form-field">
                  <span className="dns-field-label">
                    {isZh ? '连续失败判定异常' : text.admin.dnsCheck.failureThreshold}
                    <span className="dns-field-unit">{isZh ? '次' : 'runs'}</span>
                  </span>
                  <input
                    className="input"
                    type="number"
                    min="1"
                    value={settingsForm.failure_threshold}
                    onChange={(event) => setSettingsForm((current) => ({ ...current, failure_threshold: event.target.value }))}
                  />
                  <span className="dns-field-hint">{isZh ? '防偶发网络抖动误报' : 'Avoid false alerts on brief blips'}</span>
                </label>

                <label className="dns-form-field">
                  <span className="dns-field-label">
                    {isZh ? '连续成功自动恢复' : text.admin.dnsCheck.recoveryThreshold}
                    <span className="dns-field-unit">{isZh ? '次' : 'runs'}</span>
                  </span>
                  <input
                    className="input"
                    type="number"
                    min="1"
                    value={settingsForm.recovery_threshold}
                    onChange={(event) => setSettingsForm((current) => ({ ...current, recovery_threshold: event.target.value }))}
                  />
                  <span className="dns-field-hint">{isZh ? '解析修复后几次通过恢复' : 'Consecutive passes to recover'}</span>
                </label>

                <label className="dns-form-field admin-dns-field-wide">
                  <span className="dns-field-label">
                    {isZh ? '并发检测数' : text.admin.dnsCheck.concurrency}
                    <span className="dns-field-unit">{isZh ? '个域名同时查' : 'parallel'}</span>
                  </span>
                  <input
                    className="input"
                    type="number"
                    min="1"
                    value={settingsForm.max_concurrency}
                    onChange={(event) => setSettingsForm((current) => ({ ...current, max_concurrency: event.target.value }))}
                  />
                  <span className="dns-field-hint">{isZh ? '域名较多时适当调大可加快巡检，建议 5–20' : 'Increase for large fleets (5–20 recommended)'}</span>
                </label>
              </div>
            </div>

            {/* 分节 3：DNS 解析节点 */}
            <div className="admin-dns-subsection">
              <div className="admin-dns-subsection-head">
                <h3 className="inline-flex items-center gap-1.5">
                  <Server size={13} aria-hidden="true" />
                  <span>{isZh ? 'DNS 解析服务器' : text.admin.dnsCheck.resolvers}</span>
                </h3>
                <span className="admin-dns-subsection-meta">
                  {isZh ? `已填 ${activeResolvers.length} 个` : `${activeResolvers.length} configured`}
                </span>
              </div>
              <div className="admin-dns-node-chips" role="group" aria-label={isZh ? '常用公共 DNS 快捷填入' : 'Common public DNS presets'}>
                {PUBLIC_DNS_NODES.map((node) => {
                  const selected = activeResolvers.includes(node.addr);
                  return (
                    <button
                      key={node.addr}
                      type="button"
                      className={`admin-dns-node-chip ${selected ? 'is-selected' : ''}`}
                      disabled={saveSettings.isPending}
                      onClick={() => toggleResolverNode(node.addr)}
                    >
                      {selected ? <Check size={12} aria-hidden="true" /> : null}
                      <span>{node.label}</span>
                      <code>{node.addr.replace(':53', '')}</code>
                    </button>
                  );
                })}
              </div>
              <textarea
                className="input-textarea font-mono text-xs"
                rows={3}
                aria-label={isZh ? 'DNS 解析服务器列表' : text.admin.dnsCheck.resolvers}
                placeholder={'1.1.1.1:53\n8.8.8.8:53'}
                value={settingsForm.resolvers}
                onChange={(event) => setSettingsForm((current) => ({ ...current, resolvers: event.target.value }))}
              />
              <span className="dns-field-hint">
                {isZh ? '每行一个「IP:端口」（如 1.1.1.1:53）；留空则自动使用服务器系统默认 DNS。' : 'One IP:port per line (e.g. 1.1.1.1:53). Leave empty to use system DNS.'}
              </span>
            </div>
          </div>
        </section>

        {/* 右侧独立卡片：巡检执行记录（状态胶囊 + 立即检测 + 刷新 + 记录表） */}
        <section className="panel admin-dns-card admin-dns-runs-card">
          <header className="admin-dns-card-head">
            <div className="admin-dns-card-title-group">
              <span className="admin-dns-card-icon is-runs" aria-hidden="true">
                <Activity size={15} />
              </span>
              <div>
                <h2>{isZh ? '巡检执行记录' : text.admin.dnsCheck.title}</h2>
                <div className="external-stat-pills admin-dns-run-pills">
                  {lastRun ? (
                    <span className="external-stat-pill">
                      <span
                        className={`external-stat-bar ${lastRun.status === 'failed' ? 'is-bad' : lastRun.status === 'running' ? 'is-warn' : 'is-good'}`}
                        aria-hidden="true"
                      />
                      <span>{domainCheckStatusLabel(lastRun.status)}</span>
                      <strong className="external-stat-value">{lastRun.checked}/{lastRun.total}</strong>
                    </span>
                  ) : (
                    <span className="external-stat-pill">
                      <span className="external-stat-bar is-neutral" aria-hidden="true" />
                      <span>{text.admin.dnsCheck.noRunsYet}</span>
                    </span>
                  )}
                  {domainCheckSettings.data?.next_run_at ? (
                    <span className="external-stat-pill">
                      <Clock3 size={12} aria-hidden="true" />
                      <span>{text.admin.dnsCheck.nextRun}</span>
                      <strong className="external-stat-value">{relativeTime(domainCheckSettings.data.next_run_at)}</strong>
                    </span>
                  ) : null}
                </div>
              </div>
            </div>

            <div className="admin-dns-head-actions">
              <Button
                ref={runButtonRef}
                size="sm"
                variant="primary"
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
          </header>

          <div className="admin-dns-runs-body">
            <SearchScopeNotice
              missingSearchKeyword={dnsRunsUrlState.missingSearchKeyword}
              queryScopeDegraded={dnsRunsUrlState.queryScopeDegraded}
              onConfirmBroadenedScope={dnsRunsUrlState.confirmBroadenedScope}
            />
            <DataTable
              ariaLabel={text.admin.dnsCheck.title}
              density="compact"
              emptyLabel={text.admin.dnsCheck.empty}
              emptyTone="neutral"
              emptyIcon={<Activity size={18} strokeWidth={1.65} />}
              emptyDescription={
                isZh
                  ? '点击右上角「立即检测」或等待定时巡检即可生成记录。'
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
                { key: 'started-at', header: text.admin.dnsCheck.colTime, minWidth: '9.5rem' },
                { key: 'trigger', header: text.admin.dnsCheck.colTrigger, width: '6.5rem' },
                { key: 'status', header: text.admin.dnsCheck.colStatus, align: 'center', width: '6.5rem' },
                { key: 'progress', header: text.admin.dnsCheck.colProgress, align: 'center', width: '6rem' },
                { key: 'passed', header: text.admin.dnsCheck.colPassed, align: 'right', width: '5rem' },
                { key: 'failed', header: text.admin.dnsCheck.colFailed, align: 'right', width: '5rem' },
                { key: 'duration', header: text.admin.dnsCheck.colDuration, align: 'right', width: '5.5rem' }
              ]}
              rows={runRows.map((run) => ({
                key: run.id,
                cells: [
                  <button
                    className="inline-flex items-center gap-1.5 rounded-md border border-[color-mix(in_srgb,var(--accent)_28%,var(--border))] bg-[color-mix(in_srgb,var(--accent)_7%,var(--panel))] px-2 py-1 text-xs font-medium text-[var(--foreground)] transition-colors hover:border-[var(--accent)] hover:bg-[color-mix(in_srgb,var(--accent)_13%,var(--panel))]"
                    type="button"
                    aria-label={`${isZh ? '查看巡检详情' : 'View check details'} #${run.id}`}
                    onClick={() => setDetailRunId(run.id)}
                  >
                    <span className="tabular-nums text-[var(--muted)]">{relativeTime(run.started_at)}</span>
                    <span className="inline-flex items-center gap-0.5 font-semibold text-[var(--accent)]">
                      {isZh ? '详情' : 'Details'}
                      <ChevronRight size={13} aria-hidden="true" />
                    </span>
                  </button>,
                  domainCheckTriggerLabel(run.trigger),
                  <SeverityPill severity={run.status === 'failed' ? 'critical' : run.status === 'running' ? 'warning' : 'ok'}>{domainCheckStatusLabel(run.status)}</SeverityPill>,
                  <span className="tabular-nums">{run.checked}/{run.total}</span>,
                  <span className="tabular-nums">{run.passed}</span>,
                  <span className="tabular-nums">{run.failed}</span>,
                  <span className="tabular-nums">{domainCheckDuration(run)}</span>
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
        </section>
      </div>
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

function settingsPayload(form: DomainCheckSettingsForm): Omit<DomainCheckSettingsPayload, 'expected_version'> | null {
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
