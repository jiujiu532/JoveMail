import { useQuery } from '@tanstack/react-query';
import { Activity, AlertTriangle, Globe2, Inbox, MailPlus } from 'lucide-react';
import type { AppNotification, DomainAvailability, PlanDTO, QuotaUsageItem, User } from '../api';
import { api, quotaDimensionLabelKey } from '../api';
import type { TimeseriesStats } from '../types';
import { useText } from '../locales';
import { InfoTip, Metric, QuotaBadge, UserAvatar } from '../components/shared';
import { LineChart } from '../components/charts/LineChart';
import { displayName } from '../lib/userDisplay';
import { getStats } from '../lib/openapiClient';
import { queryKeys } from '../lib/queryKeys';
import { useAvailableDomains, validDomainList } from './inbox/useInboxQueries';
import { domainAvailabilityGroups, domainSupportsAddressType } from './inbox/utils';
import '../styles/dashboard.css';

const CORE_QUOTA_DIMENSIONS = [
  'api_call_daily',
  'mailboxes_total',
  'public_mailbox_daily',
  'domains',
  'api_keys',
  'remote_connections',
  'storage_bytes'
] as const;

function publicDomainMetric(data: DomainAvailability | undefined, text: ReturnType<typeof useText>['dashboard']) {
  if (!validDomainList(data)) return;
  if (data.public_unavailable_reason?.trim()) return { count: 0, hint: text.publicDomainsRestricted };
  // 保留私用的域也可能是 public 模式，不能把 private_domains 合入公开池。
  const { publicDomains } = domainAvailabilityGroups(data);
  const usable = publicDomains.filter((domain) => domainSupportsAddressType(domain, 'root') || domainSupportsAddressType(domain, 'subdomain'));
  if (!usable.length) return { count: 0, hint: text.publicDomainsHint };
  const hasRoot = usable.some((domain) => domainSupportsAddressType(domain, 'root'));
  return { count: usable.length, hint: hasRoot ? undefined : text.publicDomainsWildcard };
}

export function Dashboard({ user }: { user: User }) {
  const text = useText();
  const count = (value?: number) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value : text.dashboard.metricUnavailable;

  const stats = useQuery({
    queryKey: queryKeys.stats,
    // 离页后取消旧读，防止建箱前的慢响应覆盖收件箱刚设置的失效标记。
    queryFn: ({ signal }) => getStats(signal),
    staleTime: 30_000,
  });
  const domains = useAvailableDomains();
  const counts = stats.isSuccess && stats.fetchStatus === 'idle' ? stats.data : undefined;
  const pool = domains.isSuccess && domains.fetchStatus === 'idle' ? publicDomainMetric(domains.data, text.dashboard) : undefined;

  const timeseries = useQuery({
    queryKey: ['stats-timeseries'],
    queryFn: () => api<TimeseriesStats>('/api/stats/timeseries'),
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
  const urgentNotifications = (notifications.data || []).filter(
    (item) => item.type === 'MX_FAILED' || item.type === 'DOMAIN_EXPIRING' || item.type === 'DOMAIN_EXPIRED',
  );
  const userName = displayName(user);

  return (
    <div className="dashboard-home grid gap-4" role="main">
      <section className="panel dashboard-welcome">
        <div className="dashboard-welcome-inner">
          <UserAvatar user={user} className="dashboard-welcome-avatar" />
          <div className="dashboard-welcome-copy">
            <h1>{text.dashboard.welcome} {userName}</h1>
            <p className="dashboard-role-badge">{user.role === 'admin' ? text.role.admin : text.role.regularUser}</p>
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

      {(stats.isError || domains.isError) && (
        <div className="dashboard-alert dashboard-alert-critical">
          <AlertTriangle size={16} />
          <span>{stats.isError ? text.dashboard.statsError : text.dashboard.publicDomainsError}</span>
          <button className="btn-ghost" style={{ marginLeft: 'auto' }} onClick={() => {
            if (stats.isError) void stats.refetch();
            if (domains.isError) void domains.refetch();
          }}>
            {text.dashboard.retry}
          </button>
        </div>
      )}

      <div className="dashboard-metrics grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Metric icon={Inbox} label={text.dashboard.mailboxesTotal} value={count(counts?.held_domain_mailboxes)} loading={stats.isFetching} />
        <Metric icon={Globe2} label={text.dashboard.publicMailboxes} value={count(pool?.count)} loading={domains.isFetching} hint={pool?.hint} />
        <Metric icon={MailPlus} label={text.dashboard.messagesTotal} value={count(counts?.messages)} loading={stats.isFetching} />
        <Metric icon={Activity} label={text.dashboard.apiCalls} value={count(counts?.api_calls_today)} loading={stats.isFetching} />
      </div>

      {quotaUsage.isSuccess && quotaUsage.data && (
        <section className="panel dashboard-quota-panel">
          <div className="panel-header dashboard-quota-header">
            <div>
              <h2>
                {text.dashboard.quotaCardTitle}
                <InfoTip text={text.dashboard.quotaCardDesc} />
              </h2>
            </div>
            <div className="dashboard-plan-badges">
              <span className="badge dashboard-plan-pill">
                {text.dashboard.quotaPlanLabel}: {planLabel}
              </span>
              {planExpiry && (
                <span className={`badge dashboard-plan-expiry${planExpiry.urgent ? ' urgent' : ''}`} title={planExpiry.title}>
                  {planExpiry.label}
                </span>
              )}
            </div>
          </div>
          <div className="dashboard-quota-grid grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
            {CORE_QUOTA_DIMENSIONS.map((dimension) => {
              const item = quotaItems.get(dimension);
              if (!item) return null;
              const labelKey = quotaDimensionLabelKey(dimension);
              const accountingPending = dimension === 'storage_bytes' && item.accounting_ready === false;
              const hasFiniteLimit = !accountingPending && item.limit > 0;
              const usageRatio = hasFiniteLimit ? Math.min(100, Math.max(0, Math.round((item.used / item.limit) * 100))) : 0;
              const meterTone = usageRatio >= 100 ? 'is-danger' : usageRatio >= 80 ? 'is-warn' : 'is-normal';
              return (
                <div className="dashboard-quota-item" key={dimension}>
                  <div className="dashboard-quota-row">
                    <span className="dashboard-quota-label">
                      {dimension === 'mailboxes_total' ? text.dashboard.mailboxQuotaUsed : (labelKey && text.pricing.dimension[labelKey]) || dimension}
                    </span>
                    {accountingPending ? (
                      <span className="dashboard-quota-pending">{text.dashboard.storageAccounting}</span>
                    ) : (
                      <QuotaBadge used={item.used} limit={item.limit} />
                    )}
                  </div>
                  {hasFiniteLimit && (
                    <div className="dashboard-quota-meter" aria-hidden="true">
                      <span className={`dashboard-quota-meter-fill ${meterTone}`} style={{ width: `${usageRatio}%` }} />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {timeseries.isError && (
        <div className="dashboard-alert dashboard-alert-critical">
          <AlertTriangle size={16} />
          <span>{text.dashboard.timeseriesError}</span>
          <button className="btn-ghost" style={{ marginLeft: 'auto' }} onClick={() => timeseries.refetch()}>
            {text.dashboard.retry}
          </button>
        </div>
      )}

      <div className="dashboard-charts-grid grid gap-4 md:grid-cols-2 lg:grid-cols-3">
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
    </div>
  );
}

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
