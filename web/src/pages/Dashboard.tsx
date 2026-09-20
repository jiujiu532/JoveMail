import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Activity, AlertTriangle, Globe2, Inbox, MailPlus } from 'lucide-react';
import type { AppNotification, PlanDTO, PublicDomainItem, QuotaUsageItem, User } from '../api';
import { api, quotaDimensionLabelKey } from '../api';
import type { TimeseriesStats } from '../types';
import { useText } from '../locales';
import { useAppStore } from '../store';
import { DataTable, EmptyState, InfoTip, Metric, PaginationControls, QuotaBadge, UserAvatar } from '../components/shared';
import type { DataTableColumn, DataTableRow } from '../components/shared';
import { LineChart } from '../components/charts/LineChart';
import { displayName } from '../lib/userDisplay';
import { getAvailableDomains, getStats } from '../lib/openapiClient';
import { queryKeys } from '../lib/queryKeys';
import '../styles/dashboard.css';

// 配额总览卡展示的核心维度（design.md §6）。
const CORE_QUOTA_DIMENSIONS = [
  'api_call_daily',
  'mailboxes_total',
  'public_mailbox_daily',
  'domains',
  'api_keys',
  'remote_connections'
] as const;

export function Dashboard({ user }: { user: User }) {
  const setPage = useAppStore((s) => s.setPage);
  const text = useText();
  const [domainPage, setDomainPage] = useState(1);
  const pageSize = 10;

  const stats = useQuery({
    queryKey: ['stats'],
    queryFn: getStats,
    staleTime: 30_000,
  });

  const timeseries = useQuery({
    queryKey: ['stats-timeseries'],
    queryFn: () => api<TimeseriesStats>('/api/stats/timeseries'),
    staleTime: 30_000,
  });

  const domains = useQuery({
    queryKey: ['domains-available'],
    queryFn: () => getAvailableDomains(),
    staleTime: 30_000,
  });

  const notifications = useQuery({
    queryKey: ['notifications-dashboard'],
    queryFn: () => api<AppNotification[]>('/api/notifications?unread=true&limit=5'),
    retry: false,
  });

  const quotaUsage = useQuery({
    queryKey: queryKeys.quotaUsage,
    queryFn: () => api<QuotaUsageItem[]>('/api/quota/usage'),
    staleTime: 30_000,
    retry: false,
  });

  const plans = useQuery({
    queryKey: queryKeys.plans,
    queryFn: () => api<{ plans: PlanDTO[] }>('/api/plans'),
    staleTime: 60_000,
    retry: false,
  });

  const quotaItems = new Map((quotaUsage.data || []).map((item) => [item.name, item]));
  const currentPlan = user.plan_id == null
    ? null
    : (plans.data?.plans || []).find((plan) => plan.id === user.plan_id) || null;
  const planLabel = user.plan_id == null
    ? text.dashboard.quotaPlanFree
    : (user.plan_name || (currentPlan ? (currentPlan.name || currentPlan.code) : `#${user.plan_id}`));
  const planExpiry = planExpirySummary(user.plan_expires_at, text);

  const publicDomains: PublicDomainItem[] = domains.data?.public_domains || [];
  const urgentNotifications = (notifications.data || []).filter(
    (item) => item.type === 'MX_FAILED' || item.type === 'DOMAIN_EXPIRING' || item.type === 'DOMAIN_EXPIRED',
  );
  const totalPages = Math.max(1, Math.ceil(publicDomains.length / pageSize));
  const pagedDomains = publicDomains.slice((domainPage - 1) * pageSize, domainPage * pageSize);
  const userName = displayName(user);

  useEffect(() => {
    if (domainPage > totalPages) setDomainPage(totalPages);
  }, [domainPage, totalPages]);

  const domainColumns: DataTableColumn[] = [
    { key: 'domain', header: text.dashboard.tableDomain, minWidth: '14rem' },
    { key: 'mode', header: text.dashboard.tableMode, align: 'center', width: '7rem' },
    { key: 'mail', header: text.dashboard.tableMail, align: 'right', width: '7rem' },
    { key: 'actions', role: 'actions', header: text.dashboard.tableAction, align: 'right', width: '9rem' },
  ];

  const domainRows: DataTableRow[] = pagedDomains.map((domain) => ({
    key: domain.id ?? domain.domain,
    cells: [
      <div className="dashboard-domain-cell" key="domain">
        <span className="font-medium">@{domain.domain}</span>
      </div>,
      <span className="badge" key="mode">{text.dashboard.publicTag}</span>,
      <span className="tabular-nums" key="mail">
        {domain.message_count ?? 0}
      </span>,
      <button className="btn-ghost" key="action" onClick={() => setPage('inbox')}>
        <MailPlus size={14} />
        {text.dashboard.quickGenerate}
      </button>,
    ],
  }));

  return (
    <div className="dashboard-home grid gap-4" role="main">
      {/* Welcome banner */}
      <section className="panel dashboard-welcome">
        <div className="dashboard-welcome-inner">
          <UserAvatar user={user} className="dashboard-welcome-avatar" />
          <div>
            <h1>{text.dashboard.welcome} {userName}</h1>
            <p>{user.role === 'admin' ? text.role.admin : text.role.regularUser}</p>
          </div>
        </div>
      </section>

      {urgentNotifications.length > 0 && (
        <section className="dashboard-alerts">
          {urgentNotifications.slice(0, 3).map((notification) => (
            <div
              className={`dashboard-alert dashboard-alert-${notification.type === 'DOMAIN_EXPIRING' ? 'warning' : 'critical'}`}
              key={notification.id}
            >
              <AlertTriangle size={16} />
              <span>{notification.message}</span>
            </div>
          ))}
        </section>
      )}

      {notifications.isError && (
        <div className="dashboard-alert dashboard-alert-warning">
          <AlertTriangle size={16} />
          <span>{text.dashboard.notificationsError}</span>
        </div>
      )}

      {/* Stats error banner */}
      {stats.isError && (
        <div className="dashboard-alert dashboard-alert-critical">
          <AlertTriangle size={16} />
          <span>{text.dashboard.statsError}</span>
          <button className="btn-ghost" style={{ marginLeft: 'auto' }} onClick={() => stats.refetch()}>
            {text.dashboard.retry}
          </button>
        </div>
      )}

      {/* Quick stats */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Metric icon={Inbox} label={text.dashboard.mailboxesTotal} value={stats.data?.mailboxes ?? 0} loading={stats.isLoading} />
        <Metric icon={Globe2} label={text.dashboard.publicMailboxes} value={stats.data?.public_domains ?? 0} loading={stats.isLoading} />
        <Metric icon={MailPlus} label={text.dashboard.messagesTotal} value={stats.data?.messages ?? 0} loading={stats.isLoading} />
        <Metric icon={Activity} label={text.dashboard.apiCalls} value={stats.data?.api_calls_today ?? 0} loading={stats.isLoading} />
      </div>

      {/* Quota overview */}
      {quotaUsage.isSuccess && quotaUsage.data && (
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>
                {text.dashboard.quotaCardTitle}
                <InfoTip text={text.dashboard.quotaCardDesc} />
              </h2>
            </div>
            <div className="dashboard-plan-badges">
              <span className="badge">
                {text.dashboard.quotaPlanLabel}: {planLabel}
              </span>
              {planExpiry && (
                <span className={`badge dashboard-plan-expiry${planExpiry.urgent ? ' urgent' : ''}`} title={planExpiry.title}>
                  {planExpiry.label}
                </span>
              )}
            </div>
          </div>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {CORE_QUOTA_DIMENSIONS.map((dimension) => {
              const item = quotaItems.get(dimension);
              if (!item) return null;
              const labelKey = quotaDimensionLabelKey(dimension);
              return (
                <div className="flex items-center justify-between gap-2 rounded-md border border-[var(--border)] px-3 py-2" key={dimension}>
                  <span className="text-sm text-[var(--muted)]">
                    {(labelKey && text.pricing.dimension[labelKey]) || dimension}
                  </span>
                  <QuotaBadge used={item.used} limit={item.limit} />
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Timeseries error banner */}
      {timeseries.isError && (
        <div className="dashboard-alert dashboard-alert-critical">
          <AlertTriangle size={16} />
          <span>{text.dashboard.timeseriesError}</span>
          <button className="btn-ghost" style={{ marginLeft: 'auto' }} onClick={() => timeseries.refetch()}>
            {text.dashboard.retry}
          </button>
        </div>
      )}

      {/* Line charts */}
      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
        <section className="panel chart-panel">
          <div className="panel-header">
            <div>
              <h2>{text.dashboard.chartMessages}<InfoTip text={text.dashboard.last7Days} /></h2>
            </div>
          </div>
          <LineChart
            data={timeseries.data?.messages || []}
            labels={timeseries.data?.days || []}
            color="var(--primary)"
            unit={text.dashboard.chartUnitMessages}
            loading={timeseries.isLoading}
            emptyLabel={text.dashboard.chartEmptyMessages}
            ariaLabel={text.dashboard.chartMessages}
          />
        </section>
        <section className="panel chart-panel">
          <div className="panel-header">
            <div>
              <h2>{text.dashboard.chartDomains}<InfoTip text={text.dashboard.last7Days} /></h2>
            </div>
          </div>
          <LineChart
            data={timeseries.data?.domains || []}
            labels={timeseries.data?.days || []}
            color="var(--good)"
            unit={text.dashboard.chartUnitDomains}
            loading={timeseries.isLoading}
            emptyLabel={text.dashboard.chartEmptyDomains}
            ariaLabel={text.dashboard.chartDomains}
          />
        </section>
        <section className="panel chart-panel">
          <div className="panel-header">
            <div>
              <h2>{text.dashboard.chartApiCalls}<InfoTip text={text.dashboard.last7Days} /></h2>
            </div>
          </div>
          <LineChart
            data={timeseries.data?.api_calls || []}
            labels={timeseries.data?.days || []}
            color="var(--warn)"
            unit={text.dashboard.chartUnitCalls}
            loading={timeseries.isLoading}
            emptyLabel={text.dashboard.chartEmptyApiCalls}
            ariaLabel={text.dashboard.chartApiCalls}
          />
        </section>
      </div>

      {/* Public domain list with pagination */}
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>{text.dashboard.publicDomainList}<InfoTip text={text.dashboard.publicDomainListDesc} /></h2>
          </div>
          <span className="text-xs text-[var(--muted)]">
            {publicDomains.length} {text.dashboard.publicMailboxes}
          </span>
        </div>

        {domains.isLoading ? (
          <EmptyState label={text.dashboard.domainListLoading} />
        ) : domains.isError ? (
          <div style={{ padding: '0.75rem 0' }}>
            <div className="dashboard-alert dashboard-alert-critical">
              <AlertTriangle size={16} />
              <span>{text.dashboard.domainsError}</span>
              <button className="btn-ghost" style={{ marginLeft: 'auto' }} onClick={() => domains.refetch()}>
                {text.dashboard.retry}
              </button>
            </div>
          </div>
        ) : publicDomains.length > 0 ? (
          <>
            <DataTable ariaLabel={text.dashboard.publicDomainList} columns={domainColumns} rows={domainRows} emptyLabel={text.dashboard.publicDomainEmpty} />
            <PaginationControls page={domainPage} totalPages={totalPages} onPageChange={setDomainPage} />
          </>
        ) : (
          <EmptyState label={text.dashboard.publicDomainEmpty} />
        )}
      </section>
    </div>
  );
}

/** 套餐到期摘要：null = 无到期概念；urgent = 今日/已过期。 */
function planExpirySummary(value: string | undefined, text: ReturnType<typeof useText>) {
  if (!value) return null;
  const expiry = new Date(value).getTime();
  if (Number.isNaN(expiry)) return null;
  const diffDays = Math.floor((expiry - Date.now()) / 86_400_000);
  if (diffDays < 0) {
    return { label: text.dashboard.planExpired, title: value, urgent: true };
  }
  if (diffDays === 0) {
    return { label: text.dashboard.planExpiresToday, title: value, urgent: true };
  }
  if (diffDays <= 30) {
    return {
      label: text.dashboard.planExpiresIn.replace('{days}', String(diffDays)),
      title: value,
      urgent: diffDays <= 3
    };
  }
  return { label: new Date(value).toLocaleDateString(), title: value, urgent: false };
}
