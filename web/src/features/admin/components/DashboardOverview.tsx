import {
  Activity,
  BarChart3,
  Cloud,
  Database,
  Globe2,
  Inbox,
  KeyRound,
  MailPlus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Users,
  type LucideIcon,
} from 'lucide-react';
import type { User } from '../../../api';
import { currentText, useText } from '../../../locales';
import type { Page } from '../../../store';
import type { AdminGrowthCounts, AdminStats, TimeseriesStats } from '../../../types';
import {
  InfoTip,
  countDateRangeDays,
  formatLocalDate,
  type DateRangeValue,
} from '../../../components/shared';
import '../../../styles/dashboard.css';
import { hasAdminPermission, isSiteRoot } from '../permissions';
import { formatNumber, type ConfigRisk } from '../utils/adminFormatting';
import { BreakdownPanel, DashboardAlert, SummaryMetric, TrendPanel } from './DashboardCards';
import { RootWorkerOfflineBanner } from './RootWorkerOfflineBanner';

type OverviewQuickTarget = {
  path: string;
  page: Page;
};

export function DashboardOverview({
  user,
  stats,
  risks,
  statsLoading,
  statsError,
  onRetryStats,
  timeseries,
  timeseriesLoading,
  timeseriesError,
  onRetryTimeseries,
  dateRange,
  quotaAlertsTotal,
  quotaAlertsError = false,
  hasRunningCheck,
  dnsCheckError = false,
  onOpenPath,
  onOpenPage,
}: {
  user?: User | null;
  stats?: AdminStats;
  risks: ConfigRisk[];
  statsLoading: boolean;
  statsError: boolean;
  onRetryStats: () => void;
  timeseries?: TimeseriesStats;
  timeseriesLoading: boolean;
  timeseriesError: boolean;
  onRetryTimeseries: () => void;
  dateRange: DateRangeValue;
  quotaAlertsTotal: number;
  quotaAlertsError?: boolean;
  hasRunningCheck: boolean;
  dnsCheckError?: boolean;
  onOpenPath?: (path: string) => void;
  onOpenPage?: (page: Page) => void;
}) {
  const text = useText();
  const rangeDays = Math.max(1, countDateRangeDays(dateRange));
  const { growth, isPresetWindow, hasRemoteGrowth } = resolveWindowGrowth(
    stats,
    timeseries,
    dateRange,
    rangeDays
  );
  const rangeLabel = (
    isPresetWindow ? text.admin.dashboard.rangeLabel : text.admin.dashboard.customRangeLabel
  ).replace('{days}', String(rangeDays));
  const remoteGrowthLabel = hasRemoteGrowth
    ? rangeLabel
    : text.admin.dashboard.customRangeUnavailable;
  const domainsTotal = stats?.total_domains ?? 0;
  const usersTotal = stats?.users ?? 0;

  // T13：按当前管理员权限门禁概览快捷入口，无权目标仅只读展示，避免点击跳入 403
  const hasPermissionContext = user !== undefined;
  const canOpenDomains = !hasPermissionContext || hasAdminPermission(user, 'domains');
  const canOpenUsers = !hasPermissionContext || hasAdminPermission(user, 'users');
  const canOpenQuotaAlerts = !hasPermissionContext || hasAdminPermission(user, 'overview');
  const canOpenSiteSettings = !hasPermissionContext || isSiteRoot(user);

  const openTarget = (target: OverviewQuickTarget) => {
    if (onOpenPath) {
      onOpenPath(target.path);
      return;
    }
    onOpenPage?.(target.page);
  };

  const systemRiskItems = buildSystemRiskItems(
    text,
    stats,
    risks,
    quotaAlertsTotal,
    quotaAlertsError,
    hasRunningCheck,
    dnsCheckError,
    {
      domains: canOpenDomains,
      quotaAlerts: canOpenQuotaAlerts,
      siteSettings: canOpenSiteSettings,
    },
    openTarget
  );

  const domainBreakdown = [
    { label: text.admin.dashboard.breakdownActiveDomains, value: stats?.active_domains ?? 0, tone: 'good' as const },
    { label: text.admin.dashboard.breakdownFailedDomains, value: stats?.failed_domains ?? 0, tone: 'bad' as const },
    { label: text.admin.dashboard.breakdownPublicDomains, value: stats?.public_domains ?? 0, tone: 'focus' as const },
    { label: text.admin.dashboard.breakdownPrivateDomains, value: stats?.private_domains ?? 0, tone: 'neutral' as const },
  ];
  const userBreakdown = [
    { label: text.admin.dashboard.breakdownEnabledUsers, value: stats?.enabled_users ?? 0, tone: 'good' as const },
    { label: text.admin.dashboard.breakdownDisabledUsers, value: stats?.disabled_users ?? 0, tone: 'bad' as const },
    { label: text.admin.dashboard.breakdownAdminUsers, value: stats?.admin_users ?? 0, tone: 'focus' as const },
    { label: text.admin.dashboard.breakdownRegularUsers, value: stats?.regular_users ?? 0, tone: 'neutral' as const },
  ];
  const mailboxBreakdown = [
    { label: text.admin.dashboard.breakdownPublicMailboxes, value: stats?.public_mailboxes ?? 0, tone: 'focus' as const },
    { label: text.admin.dashboard.breakdownPrivateMailboxes, value: stats?.private_mailboxes ?? 0, tone: 'neutral' as const },
  ];
  const firstPartyMessages = stats?.first_party_messages ?? stats?.messages ?? 0;
  const remoteMessages = stats?.remote_messages ?? 0;
  const remoteConnections = stats?.remote_connections ?? 0;
  const messageBreakdown = [
    { label: text.admin.dashboard.breakdownFirstPartyMessages, value: firstPartyMessages, tone: 'focus' as const },
    { label: text.admin.dashboard.breakdownRemoteMessages, value: remoteMessages, tone: 'neutral' as const },
  ];
  const remoteBreakdown = [
    { label: text.admin.dashboard.breakdownRemoteHealthy, value: stats?.remote_connections_healthy ?? 0, tone: 'good' as const },
    { label: text.admin.dashboard.breakdownRemoteDegraded, value: stats?.remote_connections_degraded ?? 0, tone: 'bad' as const },
    { label: text.admin.dashboard.breakdownRemoteReauth, value: stats?.remote_connections_reauthorization_required ?? 0, tone: 'bad' as const },
    { label: text.admin.dashboard.breakdownRemoteInitial, value: stats?.remote_connections_initial ?? 0, tone: 'neutral' as const },
  ];

  return (
    <section className="admin-dashboard-overview" aria-labelledby="admin-dashboard-title">
      <h2 id="admin-dashboard-title" className="sr-only">
        {text.admin.dashboard.title}
      </h2>

      {statsError && <DashboardAlert label={text.admin.dashboard.statsError} onRetry={onRetryStats} />}
      <RootWorkerOfflineBanner
        showTasksLink
        onOpenTasks={onOpenPath ? () => onOpenPath('/admin/tasks') : undefined}
      />

      <div className="admin-dashboard-metrics">
        <SummaryMetric
          icon={Inbox}
          label={text.admin.dashboard.metricMailboxes}
          value={stats?.mailboxes ?? 0}
          growth={growth.mailboxes}
          growthLabel={rangeLabel}
          loading={statsLoading}
        />
        <SummaryMetric
          icon={MailPlus}
          label={text.admin.dashboard.metricMessages}
          value={firstPartyMessages}
          growth={growth.messages}
          growthLabel={rangeLabel}
          loading={statsLoading}
        />
        <SummaryMetric
          icon={Cloud}
          label={text.admin.dashboard.metricRemoteMessages}
          value={remoteMessages}
          growth={hasRemoteGrowth ? (growth.remote_messages ?? 0) : 0}
          growthLabel={remoteGrowthLabel}
          loading={statsLoading}
        />
        <SummaryMetric
          icon={Globe2}
          label={text.admin.dashboard.metricDomains}
          value={domainsTotal}
          growth={growth.domains}
          growthLabel={rangeLabel}
          loading={statsLoading}
          onClick={
            canOpenDomains
              ? () => openTarget({ path: '/admin/domains/health', page: 'admin-domains' })
              : undefined
          }
        />
        <SummaryMetric
          icon={Users}
          label={text.admin.dashboard.metricUsers}
          value={usersTotal}
          growth={growth.users}
          growthLabel={rangeLabel}
          loading={statsLoading}
          onClick={
            canOpenUsers
              ? () => openTarget({ path: '/admin/users', page: 'users' })
              : undefined
          }
        />
      </div>

      <div className="admin-dashboard-grid">
        <section className="panel admin-dashboard-chart-panel">
          <div className="panel-header admin-dashboard-panel-header">
            <div>
              <h2>
                {text.admin.dashboard.timelineTitle}
                <InfoTip
                  wide
                  text={[
                    text.admin.dashboard.timelineDesc,
                    text.admin.dashboard.timelineRangeHint
                      .replace('{start}', dateRange.start)
                      .replace('{end}', dateRange.end)
                      .replace('{days}', String(rangeDays)),
                  ].join('\n')}
                />
              </h2>
            </div>
            <span className="admin-dashboard-api-chip">
              <Activity size={14} aria-hidden="true" />
              {text.admin.dashboard.apiCallsToday.replace(
                '{count}',
                formatNumber(stats?.api_usage_today ?? 0)
              )}
            </span>
          </div>
          {timeseriesError && (
            <DashboardAlert
              label={text.admin.dashboard.timeseriesError}
              onRetry={onRetryTimeseries}
              compact
            />
          )}
          <div className="admin-dashboard-chart-grid">
            <TrendPanel
              title={text.admin.dashboard.chartNewMailboxes}
              data={timeseries?.new_mailboxes || []}
              labels={timeseries?.days || []}
              color="var(--focus)"
              unit={text.admin.dashboard.unitMailboxes}
              loading={timeseriesLoading}
              emptyLabel={text.admin.dashboard.emptyTrend}
            />
            <TrendPanel
              title={text.admin.dashboard.chartNewMessages}
              data={timeseries?.new_messages || timeseries?.messages || []}
              labels={timeseries?.days || []}
              color="var(--primary)"
              unit={text.dashboard.chartUnitMessages}
              loading={timeseriesLoading}
              emptyLabel={text.admin.dashboard.emptyTrend}
            />
            <TrendPanel
              title={text.admin.dashboard.chartNewDomains}
              data={timeseries?.new_domains || []}
              labels={timeseries?.days || []}
              color="var(--good)"
              unit={text.dashboard.chartUnitDomains}
              loading={timeseriesLoading}
              emptyLabel={text.admin.dashboard.emptyTrend}
            />
            <TrendPanel
              title={text.admin.dashboard.chartNewUsers}
              data={timeseries?.new_users || []}
              labels={timeseries?.days || []}
              color="var(--warn)"
              unit={text.admin.dashboard.unitUsers}
              loading={timeseriesLoading}
              emptyLabel={text.admin.dashboard.emptyTrend}
            />
          </div>
        </section>

        <div className="admin-dashboard-side-stack">
          <section className="panel admin-dashboard-side-panel">
            <div className="panel-header admin-dashboard-panel-header">
              <div>
                <h2 className="page-title-with-tip">
                  <span>{text.admin.dashboard.riskTitle}</span>
                  <InfoTip wide text={text.admin.dashboard.riskDesc} />
                </h2>
              </div>
            </div>
            <div className="admin-dashboard-action-list">
              {systemRiskItems.map((item) =>
                item.onClick ? (
                  <button
                    key={item.key}
                    type="button"
                    data-risk-key={item.key}
                    className={`admin-dashboard-action admin-dashboard-action-${item.level}`}
                    onClick={item.onClick}
                  >
                    <item.icon size={16} aria-hidden="true" />
                    <span>
                      <b>{item.title}</b>
                      <small>{item.desc}</small>
                    </span>
                    <strong>{item.count}</strong>
                  </button>
                ) : (
                  <div
                    key={item.key}
                    data-risk-key={item.key}
                    data-readonly="true"
                    className={`admin-dashboard-action admin-dashboard-action-${item.level} is-readonly`}
                  >
                    <item.icon size={16} aria-hidden="true" />
                    <span>
                      <b>{item.title}</b>
                      <small>{item.desc}</small>
                    </span>
                    <strong>{item.count}</strong>
                  </div>
                )
              )}
            </div>
          </section>

          <BreakdownPanel
            title={text.admin.dashboard.remoteBreakdownTitle}
            total={remoteConnections}
            items={remoteBreakdown}
          />
        </div>
      </div>

      <div className="admin-dashboard-breakdowns">
        <BreakdownPanel
          title={text.admin.dashboard.domainBreakdownTitle}
          total={domainsTotal}
          items={domainBreakdown}
        />
        <BreakdownPanel
          title={text.admin.dashboard.userBreakdownTitle}
          total={usersTotal}
          items={userBreakdown}
        />
        <BreakdownPanel
          title={text.admin.dashboard.mailboxBreakdownTitle}
          total={stats?.mailboxes ?? 0}
          items={mailboxBreakdown}
        />
        <BreakdownPanel
          title={text.admin.dashboard.messageBreakdownTitle}
          total={firstPartyMessages + remoteMessages}
          items={messageBreakdown}
        />
      </div>
    </section>
  );
}

function sumSeries(values?: number[]): number {
  if (!values?.length) return 0;
  return values.reduce((total, item) => total + (Number.isFinite(item) ? item : 0), 0);
}

function resolveWindowGrowth(
  stats: AdminStats | undefined,
  timeseries: TimeseriesStats | undefined,
  dateRange: DateRangeValue,
  rangeDays: number
): { growth: AdminGrowthCounts; isPresetWindow: boolean; hasRemoteGrowth: boolean } {
  const todayISO = formatLocalDate(new Date());
  const endsToday = dateRange.end === todayISO;
  let presetGrowth: AdminGrowthCounts | null = null;
  let isPresetWindow = false;

  if (endsToday && stats?.growth) {
    if (rangeDays === 1) {
      presetGrowth = stats.growth.today || null;
    } else if (rangeDays === 7) {
      presetGrowth = stats.growth.last_7_days || null;
      isPresetWindow = true;
    } else if (rangeDays === 30) {
      presetGrowth = stats.growth.last_30_days || null;
      isPresetWindow = true;
    } else if (rangeDays === 90) {
      presetGrowth = stats.growth.last_90_days || null;
      isPresetWindow = true;
    }
  }

  const base = presetGrowth || emptyGrowth();
  const hasSeries = Boolean(timeseries?.days?.length);
  // 优先使用按日序列计算自定义区间增量，仅在旧后端未返回对应字段时降级提示
  const hasRemoteSeries = hasSeries && Array.isArray(timeseries?.new_remote_messages);

  return {
    growth: {
      mailboxes: hasSeries ? sumSeries(timeseries?.new_mailboxes) : base.mailboxes,
      messages: hasSeries
        ? sumSeries(timeseries?.new_messages ?? timeseries?.messages)
        : base.messages,
      domains: hasSeries ? sumSeries(timeseries?.new_domains) : base.domains,
      users: hasSeries ? sumSeries(timeseries?.new_users) : base.users,
      api_calls: hasSeries ? sumSeries(timeseries?.api_calls) : base.api_calls,
      remote_messages: hasRemoteSeries
        ? sumSeries(timeseries?.new_remote_messages)
        : (presetGrowth?.remote_messages ?? 0),
    },
    isPresetWindow,
    hasRemoteGrowth: hasRemoteSeries || presetGrowth !== null || !hasSeries,
  };
}

function emptyGrowth(): AdminGrowthCounts {
  return { messages: 0, remote_messages: 0, mailboxes: 0, domains: 0, users: 0, api_calls: 0 };
}

function buildSystemRiskItems(
  text: ReturnType<typeof currentText>,
  stats: AdminStats | undefined,
  risks: ConfigRisk[],
  quotaAlertsTotal: number,
  quotaAlertsError: boolean,
  hasRunningCheck: boolean,
  dnsCheckError: boolean,
  access: {
    domains: boolean;
    quotaAlerts: boolean;
    siteSettings: boolean;
  },
  openTarget: (target: OverviewQuickTarget) => void
) {
  const failedDomains = stats?.failed_domains ?? 0;
  const staleDomains = stats?.stale_domains ?? 0;
  const expiringDomains = stats?.expiring_domains ?? 0;
  const expiredDomains = stats?.expired_domains ?? 0;
  const domainRiskCount = failedDomains + staleDomains + expiringDomains + expiredDomains;
  const configRiskCount = risks.length;
  return [
    {
      key: 'domain-health',
      icon: domainRiskCount > 0 ? ShieldAlert : ShieldCheck,
      level: domainRiskCount > 0 ? 'warning' : 'ok',
      title: text.admin.dashboard.riskDomainTitle,
      desc: text.admin.dashboard.riskDomainDesc
        .replace('{failed}', formatNumber(failedDomains))
        .replace('{stale}', formatNumber(staleDomains))
        .replace('{expiring}', formatNumber(expiringDomains + expiredDomains)),
      count: formatNumber(domainRiskCount),
      onClick: access.domains
        ? () => openTarget({ path: '/admin/domains/health', page: 'admin-domains' })
        : undefined,
    },
    {
      key: 'quota-alerts',
      icon: BarChart3,
      level: quotaAlertsError || quotaAlertsTotal > 0 ? 'warning' : 'ok',
      title: text.admin.dashboard.riskQuotaTitle,
      desc: quotaAlertsError
        ? text.admin.dashboard.riskQuotaError
        : quotaAlertsTotal > 0
          ? text.admin.dashboard.riskQuotaDesc
          : text.admin.dashboard.riskQuotaEmpty,
      count: quotaAlertsError ? '—' : formatNumber(quotaAlertsTotal),
      onClick: access.quotaAlerts
        ? () => openTarget({ path: '/admin/quota-alerts', page: 'admin-quota-alerts' })
        : undefined,
    },
    {
      key: 'config-risks',
      icon: configRiskCount > 0 ? KeyRound : ShieldCheck,
      level: configRiskCount > 0 ? 'warning' : 'ok',
      title: text.admin.dashboard.riskConfigTitle,
      desc:
        configRiskCount > 0
          ? stats?.dev_mode
            ? text.admin.dashboard.riskConfigDevMode
            : risks.map((risk) => risk.title).join(' / ')
          : text.admin.dashboard.riskConfigEmpty,
      count: formatNumber(configRiskCount),
      onClick: access.siteSettings
        ? () => openTarget({ path: '/admin/settings/registration', page: 'admin-oauth' })
        : undefined,
    },
    {
      key: 'dns-check',
      icon: dnsCheckError || hasRunningCheck ? RefreshCw : Database,
      level: dnsCheckError || hasRunningCheck || staleDomains > 0 ? 'warning' : 'ok',
      title: text.admin.dashboard.riskDnsTitle,
      desc: dnsCheckError
        ? text.admin.dashboard.riskDnsError
        : hasRunningCheck
          ? text.admin.dashboard.riskDnsRunning
          : text.admin.dashboard.riskDnsDesc.replace('{stale}', formatNumber(staleDomains)),
      count: dnsCheckError
        ? '—'
        : hasRunningCheck
          ? text.admin.dashboard.runningTag
          : formatNumber(staleDomains),
      onClick: access.domains
        ? () => openTarget({ path: '/admin/domains/inspections', page: 'admin-dns' })
        : undefined,
    },
  ] as Array<{
    key: string;
    icon: LucideIcon;
    level: 'ok' | 'warning' | 'critical';
    title: string;
    desc: string;
    count: string;
    onClick?: () => void;
  }>;
}
