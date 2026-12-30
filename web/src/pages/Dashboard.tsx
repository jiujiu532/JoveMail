import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  BarChart3,
  Check,
  Copy,
  Globe2,
  HardDrive,
  Inbox,
  KeyRound,
  Mail,
  MailPlus,
  Plug,
  RefreshCw,
  ScanSearch,
  TrendingUp
} from 'lucide-react';
import { useEffect, useMemo, useState, type CSSProperties, type MouseEvent } from 'react';
import { toast } from 'sonner';
import type {
  AppNotification,
  DomainAvailability,
  MessageSummary,
  PaginatedResponse,
  QuotaUsageItem,
  User
} from '../api';
import { api, quotaDimensionLabelKey } from '../api';
import type { TimeseriesStats } from '../types';
import { useText } from '../locales';
import {
  DateRangePicker,
  Metric,
  QuotaBadge,
  SegmentedTabs,
  createPresetDateRange,
  type DateRangeValue
} from '../components/shared';
import { LineChart, type ChartDisplayType } from '../components/charts/LineChart';
import { mailPlaneNavFlags, useMailPlanes } from '../hooks/useMailPlanes';
import { copy } from '../lib/clipboard';
import { relativeTime } from '../lib/display';
import { displayName } from '../lib/userDisplay';
import { getStats } from '../lib/openapiClient';
import { queryKeys } from '../lib/queryKeys';
import { pageToStandardPath } from '../lib/routeCatalog';
import { navigateViaRouter } from '../lib/routerBridge';
import { useAppStore, type Page } from '../store';
import { useAvailableDomains, validDomainList } from './inbox/useInboxQueries';
import { domainAvailabilityGroups, domainSupportsAddressType } from './inbox/utils';
import '../styles/dashboard.css';

// 6 项常规限额维度在右侧配额面板内以 2×3 紧凑网格呈现，总存储收纳至顶部状态条。
const GRID_QUOTA_DIMENSIONS = [
  'api_call_daily',
  'mailboxes_total',
  'domain_mailbox_daily',
  'domains',
  'api_keys',
  'remote_connections'
] as const;

const STORAGE_QUOTA_DIMENSION = 'storage_bytes' as const;
const RECENT_EMAILS_LIMIT = 5;

type TrendMetricKey = 'messages' | 'api_calls' | 'domains';

interface TrendMetricStats {
  total: number;
  latest: number;
  netDelta: number;
  avg: number;
  peak: number;
  peakDate: string | null;
  activeDays: number;
  totalDays: number;
}

function summarizeTrendSeries(values: number[], labels: string[]): TrendMetricStats {
  const totalDays = Math.max(values.length, labels.length);
  if (!values.length) {
    return { total: 0, latest: 0, netDelta: 0, avg: 0, peak: 0, peakDate: null, activeDays: 0, totalDays };
  }
  let total = 0;
  let peak = 0;
  let peakIdx = -1;
  let activeDays = 0;
  for (let i = 0; i < values.length; i += 1) {
    const val = Number.isFinite(values[i]) ? Math.max(0, values[i]) : 0;
    total += val;
    if (val > 0) activeDays += 1;
    if (val > peak) {
      peak = val;
      peakIdx = i;
    }
  }
  const latest = Number.isFinite(values[values.length - 1]) ? Math.max(0, values[values.length - 1]) : 0;
  const first = Number.isFinite(values[0]) ? Math.max(0, values[0]) : 0;
  const rawPeakLabel = peakIdx >= 0 ? (labels[peakIdx] ?? null) : null;
  const peakDate = rawPeakLabel && rawPeakLabel.split('-').length === 3
    ? rawPeakLabel.slice(5)
    : rawPeakLabel;
  return {
    total,
    latest,
    netDelta: latest - first,
    avg: values.length > 0 ? total / values.length : 0,
    peak,
    peakDate: peak > 0 ? peakDate : null,
    activeDays,
    totalDays: Math.max(1, totalDays),
  };
}

function MiniSparkline({ data, color }: { data: number[]; color: string }) {
  const width = 56;
  const height = 20;
  const hasAny = data.some((val) => val > 0);
  if (!data.length || !hasAny) {
    return (
      <svg className="dashboard-mini-sparkline" viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
        <line
          x1="2"
          y1={height - 4}
          x2={width - 2}
          y2={height - 4}
          stroke="var(--border-strong)"
          strokeWidth="1.2"
          strokeDasharray="2 2.5"
          strokeOpacity="0.65"
        />
      </svg>
    );
  }
  const max = Math.max(...data, 1);
  const step = data.length > 1 ? (width - 4) / (data.length - 1) : 0;
  const points = data.map((val, idx) => {
    const x = data.length > 1 ? 2 + idx * step : width / 2;
    const y = height - 3 - (Math.max(0, val) / max) * (height - 6);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  return (
    <svg className="dashboard-mini-sparkline" viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
      <polyline
        fill="none"
        stroke={color}
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        points={points.join(' ')}
      />
    </svg>
  );
}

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
  const isZh = useAppStore((state) => state.language) === 'zh-CN';
  const queryClient = useQueryClient();
  const count = (value?: number) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value : text.dashboard.metricUnavailable;

  const stats = useQuery({
    queryKey: queryKeys.stats,
    // 离页后取消旧读，防止建箱前的慢响应覆盖收件箱刚设置的失效标记。
    queryFn: ({ signal }) => getStats(signal),
    staleTime: 30_000,
  });
  const domains = useAvailableDomains();
  const mailPlanes = useMailPlanes();
  const { domainEnabled, advancedEnabled } = mailPlaneNavFlags(mailPlanes.data);
  const isPageEnabled = (target: Page) => {
    if (target === 'inbox') return domainEnabled;
    if (target === 'external-accounts' || target === 'advanced-mailboxes') return advancedEnabled;
    return true;
  };
  const counts = stats.isSuccess && stats.fetchStatus === 'idle' ? stats.data : undefined;
  const pool = domains.isSuccess && domains.fetchStatus === 'idle' ? publicDomainMetric(domains.data, text.dashboard) : undefined;

  const [defaultRange] = useState<DateRangeValue>(() => createPresetDateRange(7));
  const [mountNow] = useState(() => Date.now());
  const [dateRange, setDateRange] = useState<DateRangeValue>(defaultRange);
  const [activeTrendKey, setActiveTrendKey] = useState<TrendMetricKey>('messages');
  const [trendChartType, setTrendChartType] = useState<ChartDisplayType>('area');
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const isDefaultRange = dateRange.start === defaultRange.start && dateRange.end === defaultRange.end;

  const recentEmails = useQuery({
    queryKey: ['dashboard-recent-emails', RECENT_EMAILS_LIMIT],
    queryFn: ({ signal }) =>
      api<PaginatedResponse<MessageSummary>>(`/api/emails/recent?limit=${RECENT_EMAILS_LIMIT}`, {
        signal,
      }),
    staleTime: 15_000,
    retry: false,
  });

  const timeseries = useQuery({
    queryKey: isDefaultRange ? ['stats-timeseries'] : ['stats-timeseries', dateRange.start, dateRange.end],
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({ start: dateRange.start, end: dateRange.end });
      return api<TimeseriesStats>(`/api/stats/timeseries?${params.toString()}`, { signal });
    },
    staleTime: 30_000,
  });

  const notifications = useQuery({
    queryKey: ['notifications-dashboard'],
    queryFn: ({ signal }) =>
      api<AppNotification[]>('/api/notifications?unread=true&limit=5', { signal }),
    retry: false,
  });

  const quotaUsage = useQuery({
    queryKey: queryKeys.quotaUsage,
    queryFn: ({ signal }) => api<QuotaUsageItem[]>('/api/quota/usage', { signal }),
    staleTime: 30_000,
    retry: false,
  });

  const quotaItems = new Map((quotaUsage.data || []).map((item) => [item.name, item]));
  const planLabel = user.effective_plan_name || (user.effective_plan_id == null
    ? text.dashboard.metricUnavailable : `#${user.effective_plan_id}`);
  const planExpiry = planExpirySummary(user.effective_plan_expires_at, text, mountNow);
  // 到期时重新向服务端读取下一档及对应额度，低档可能仍然有效。
  useEffect(() => {
    if (!user.effective_plan_expires_at) return;
    const expiry = Date.parse(user.effective_plan_expires_at);
    if (!Number.isFinite(expiry)) return;
    let timer: number;
    const refreshAtExpiry = () => {
      const delay = expiry - Date.now();
      if (delay > 0) {
        timer = window.setTimeout(refreshAtExpiry, Math.min(delay, 2_147_483_647));
        return;
      }
      void queryClient.invalidateQueries({ queryKey: queryKeys.me });
      void queryClient.invalidateQueries({ queryKey: queryKeys.quotaUsage });
    };
    refreshAtExpiry();
    return () => window.clearTimeout(timer);
  }, [queryClient, user.effective_plan_expires_at]);
  const urgentNotifications = (notifications.data || []).filter(
    (item) => item.type === 'MX_FAILED' || item.type === 'DOMAIN_EXPIRING' || item.type === 'DOMAIN_EXPIRED',
  );
  const userName = displayName(user);
  const navigate = (page: Page) => navigateViaRouter(pageToStandardPath(page));
  const storageItem = quotaItems.get(STORAGE_QUOTA_DIMENSION);
  const storageLabelKey = quotaDimensionLabelKey(STORAGE_QUOTA_DIMENSION);
  const storageLabel = (storageLabelKey && text.pricing.dimension[storageLabelKey]) || STORAGE_QUOTA_DIMENSION;
  const storageAccountingPending = storageItem?.accounting_ready === false;

  const recentItems = recentEmails.data?.items || [];
  const recentTotal = recentEmails.data?.total ?? recentItems.length;
  const isRefreshing = stats.isFetching || recentEmails.isFetching || quotaUsage.isFetching || timeseries.isFetching;

  const handleRefreshAll = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.me });
    void queryClient.invalidateQueries({ queryKey: queryKeys.stats });
    void queryClient.invalidateQueries({ queryKey: ['dashboard-recent-emails'] });
    void queryClient.invalidateQueries({ queryKey: queryKeys.quotaUsage });
    void queryClient.invalidateQueries({ queryKey: ['stats-timeseries'] });
    void domains.refetch();
  };

  const handleOpenRecentMessage = (message: MessageSummary) => {
    if (!domainEnabled) return;
    useAppStore.getState().setEmail(message.recipient);
    navigate('inbox');
  };

  const handleCopyCode = (event: MouseEvent<HTMLButtonElement>, message: MessageSummary) => {
    event.stopPropagation();
    if (!message.verification_code) return;
    copy(message.verification_code);
    setCopiedMsgId(message.id);
    toast.success(isZh ? `已复制验证码 ${message.verification_code}` : `Copied code ${message.verification_code}`);
    window.setTimeout(() => {
      setCopiedMsgId((current) => (current === message.id ? null : current));
    }, 1800);
  };

  const quickActions: Array<{
    page: Page;
    icon: typeof MailPlus;
    title: string;
    desc: string;
  }> = (isZh
    ? [
        { page: 'inbox' as Page, icon: MailPlus, title: '生成域名邮箱', desc: '创建临时或自定义地址' },
        { page: 'domain-management' as Page, icon: Globe2, title: '接入我的域名', desc: '绑定自有域并配置 MX' },
        { page: 'api-keys' as Page, icon: KeyRound, title: '创建 API 密钥', desc: '自动化脚本与接口鉴权' },
        { page: 'extractor-rules' as Page, icon: ScanSearch, title: '配置提取规则', desc: '正则自动识别验证码' },
        { page: 'external-accounts' as Page, icon: Plug, title: '绑定外部邮箱', desc: '导入 Gmail / Outlook' }
      ]
    : [
        { page: 'inbox' as Page, icon: MailPlus, title: 'Create Mailbox', desc: 'Generate temp or custom address' },
        { page: 'domain-management' as Page, icon: Globe2, title: 'Add Domain', desc: 'Connect domain & verify MX' },
        { page: 'api-keys' as Page, icon: KeyRound, title: 'API Keys', desc: 'Authenticate automation scripts' },
        { page: 'extractor-rules' as Page, icon: ScanSearch, title: 'Extractor Rules', desc: 'Auto-extract OTP codes' },
        { page: 'external-accounts' as Page, icon: Plug, title: 'External Accounts', desc: 'Import Gmail / Outlook' }
      ]
  ).filter((action) => isPageEnabled(action.page));

  const hasQuotaSection = quotaUsage.isSuccess && Boolean(quotaUsage.data);

  const trendLabels = useMemo(() => timeseries.data?.days || [], [timeseries.data?.days]);
  const trendConfigs = useMemo(() => {
    const msgSeries = timeseries.data?.messages || [];
    const apiSeries = timeseries.data?.api_calls || [];
    const domainSeries = timeseries.data?.domains || [];
    return [
      {
        key: 'messages' as const,
        kind: 'flow' as const,
        label: text.dashboard.chartMessages,
        shortLabel: isZh ? '收信趋势' : 'Mail Volume',
        color: 'var(--primary)',
        unit: text.dashboard.chartUnitMessages,
        data: msgSeries,
        stats: summarizeTrendSeries(msgSeries, trendLabels),
        emptyLabel: text.dashboard.chartEmptyMessages,
        emptyHint: isZh ? '在所选时间段内尚未收到域名邮件，生成邮箱即可开始实时记录。' : 'No domain messages in this window yet. Create a mailbox to start tracking.',
        actionLabel: text.dashboard.quickGenerate,
        actionPage: 'inbox' as Page,
      },
      {
        key: 'api_calls' as const,
        kind: 'flow' as const,
        label: text.dashboard.chartApiCalls,
        shortLabel: isZh ? 'API 调用' : 'API Calls',
        color: 'var(--warn)',
        unit: text.dashboard.chartUnitCalls,
        data: apiSeries,
        stats: summarizeTrendSeries(apiSeries, trendLabels),
        emptyLabel: text.dashboard.chartEmptyApiCalls,
        emptyHint: isZh ? '创建 API 密钥并调用收信接口后，这里会按天记录调用量走势。' : 'Create an API key and call mail endpoints to track daily API usage.',
        actionLabel: isZh ? '创建 API 密钥' : 'Create API Key',
        actionPage: 'api-keys' as Page,
      },
      {
        key: 'domains' as const,
        kind: 'snapshot' as const,
        label: text.dashboard.chartDomains,
        shortLabel: isZh ? '域名资产' : 'Domains',
        color: 'var(--good)',
        unit: text.dashboard.chartUnitDomains,
        data: domainSeries,
        stats: summarizeTrendSeries(domainSeries, trendLabels),
        emptyLabel: text.dashboard.chartEmptyDomains,
        emptyHint: isZh ? '绑定并验证自有域名后，这里会展示区间内域名资产的保有变化。' : 'Connect and verify your own domain to track domain holdings over time.',
        actionLabel: isZh ? '接入我的域名' : 'Add Domain',
        actionPage: 'domain-management' as Page,
      },
    ];
  }, [isZh, text.dashboard, timeseries.data?.api_calls, timeseries.data?.domains, timeseries.data?.messages, trendLabels]);

  const activeTrend = trendConfigs.find((item) => item.key === activeTrendKey) ?? trendConfigs[0];
  const activeRatioPct = Math.min(
    100,
    Math.round((activeTrend.stats.activeDays / Math.max(1, activeTrend.stats.totalDays)) * 100),
  );
  const formattedAvg = activeTrend.stats.avg >= 10
    ? Math.round(activeTrend.stats.avg).toLocaleString()
    : activeTrend.stats.avg.toFixed(1);

  return (
    <div className="dashboard-home grid gap-4">
      {/* ① 极简紧凑页头栏（无巨幅欢迎卡，把黄金首屏留给活数据与操作） */}
      <header className="dashboard-topbar-strip">
        <div className="dashboard-topbar-left">
          <h1>{text.dashboard.welcome} {userName}</h1>
          <div className="dashboard-welcome-meta">
            <span className="dashboard-role-badge">
              {user.role === 'admin' ? text.role.admin : text.role.regularUser}
            </span>
            <span className="dashboard-welcome-plan">
              {text.dashboard.quotaPlanLabel}: <strong>{planLabel}</strong>
            </span>
            {planExpiry && (
              <span
                className={`dashboard-welcome-expiry${planExpiry.urgent ? ' is-urgent' : ''}`}
                title={planExpiry.title}
              >
                {planExpiry.label}
              </span>
            )}
            {storageItem && (
              <span className="dashboard-storage-pill">
                <HardDrive size={12} strokeWidth={1.9} aria-hidden="true" />
                <span className="dashboard-storage-label">{storageLabel}</span>
                {storageAccountingPending ? (
                  <span className="dashboard-quota-pending">{text.dashboard.storageAccounting}</span>
                ) : (
                  <QuotaBadge used={storageItem.used} limit={storageItem.limit} />
                )}
              </span>
            )}
          </div>
        </div>

        <div className="dashboard-topbar-actions">
          <button
            type="button"
            className="dashboard-header-btn"
            onClick={handleRefreshAll}
            disabled={isRefreshing}
          >
            <RefreshCw size={14} className={isRefreshing ? 'animate-spin' : ''} aria-hidden="true" />
            <span>{text.common.refresh}</span>
          </button>
          <button
            type="button"
            className="dashboard-header-btn is-accent"
            onClick={() => navigate('pricing')}
          >
            <span>{text.page.pricing}</span>
            <ArrowRight size={14} strokeWidth={1.9} aria-hidden="true" />
          </button>
        </div>
      </header>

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

      {/* ② 4 格紧凑核心指标条 */}
      <div className="dashboard-metrics grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Metric
          icon={Inbox}
          label={text.dashboard.mailboxesTotal}
          value={count(counts?.held_domain_mailboxes)}
          loading={stats.isFetching}
          tone="primary"
          onClick={domainEnabled ? () => navigate('inbox') : undefined}
        />
        <Metric
          icon={Globe2}
          label={text.dashboard.publicMailboxes}
          value={count(pool?.count)}
          loading={domains.isFetching}
          hint={pool?.hint}
          tone="good"
          onClick={() => navigate('domain-management')}
        />
        <Metric
          icon={MailPlus}
          label={text.dashboard.messagesTotal}
          value={count(counts?.messages)}
          loading={stats.isFetching}
          tone="accent"
          onClick={domainEnabled ? () => navigate('inbox') : undefined}
        />
        <Metric
          icon={Activity}
          label={text.dashboard.apiCalls}
          value={count(counts?.api_calls_today)}
          loading={stats.isFetching}
          tone="warn"
          onClick={() => navigate('api-keys')}
        />
      </div>

      {timeseries.isError && (
        <div className="dashboard-alert dashboard-alert-critical">
          <AlertTriangle size={16} />
          <span>{text.dashboard.timeseriesError}</span>
          <button className="btn-ghost" style={{ marginLeft: 'auto' }} onClick={() => timeseries.refetch()}>
            {text.dashboard.retry}
          </button>
        </div>
      )}

      {/* ③ 黄金核心主位：工作区趋势（宽幅交互主图 + 指标切换 Tab + 区间统计摘要） */}
      <section className="panel dashboard-trends-panel">
        <div className="dashboard-trends-toolbar">
          <div className="dashboard-trends-heading">
            <h2>{text.dashboard.trendsTitle}</h2>
          </div>
          <div className="dashboard-trends-controls">
            <SegmentedTabs
              variant="surface"
              size="sm"
              className="dashboard-trend-mode-tabs"
              value={trendChartType}
              ariaLabel={isZh ? '图表形态' : 'Chart type'}
              items={[
                { value: 'area', label: isZh ? '面积' : 'Area', icon: <TrendingUp size={13} strokeWidth={1.9} aria-hidden="true" /> },
                { value: 'bar', label: isZh ? '柱状' : 'Bar', icon: <BarChart3 size={13} strokeWidth={1.9} aria-hidden="true" /> }
              ]}
              onValueChange={setTrendChartType}
            />
            <DateRangePicker
              value={dateRange}
              onChange={setDateRange}
              ariaLabel={text.dashboard.trendsRangeAria}
              align="end"
            />
          </div>
        </div>

        {/* 3 项指标切换标签：自带实时区间小计与微型迷你折线 */}
        <div className="dashboard-trend-tabs" role="tablist" aria-label={text.dashboard.trendsTitle}>
          {trendConfigs.map((item) => {
            const isSelected = item.key === activeTrend.key;
            const headlineValue = item.kind === 'snapshot' ? item.stats.latest : item.stats.total;
            const subCaption = item.kind === 'snapshot'
              ? (item.stats.netDelta > 0
                ? (isZh ? `区间 +${item.stats.netDelta}` : `+${item.stats.netDelta} in window`)
                : (isZh ? '期末保有' : 'End of period'))
              : (isZh ? '区间累计' : 'Period total');
            return (
              <button
                key={item.key}
                type="button"
                role="tab"
                aria-selected={isSelected}
                className={`dashboard-trend-tab${isSelected ? ' is-active' : ''}`}
                style={{ '--trend-accent': item.color } as CSSProperties}
                onClick={() => setActiveTrendKey(item.key)}
              >
                <div className="dashboard-trend-tab-top">
                  <span className="dashboard-trend-tab-label">
                    <i className="dashboard-trend-tab-dot" aria-hidden="true" />
                    <span>{item.shortLabel}</span>
                  </span>
                  <span className="dashboard-trend-tab-caption">{subCaption}</span>
                </div>
                <div className="dashboard-trend-tab-bottom">
                  <strong className="dashboard-trend-tab-value">
                    {headlineValue.toLocaleString()}
                    <span className="dashboard-trend-tab-unit">{item.unit}</span>
                  </strong>
                  <MiniSparkline data={item.data} color={item.color} />
                </div>
              </button>
            );
          })}
        </div>

        {/* 宽幅交互主图 + 右侧区间统计摘要 */}
        <div className="dashboard-trend-stage">
          <div className="dashboard-trend-canvas">
            <LineChart
              data={activeTrend.data}
              labels={trendLabels}
              color={activeTrend.color}
              unit={activeTrend.unit}
              loading={timeseries.isLoading}
              chartType={trendChartType}
              onChartTypeChange={setTrendChartType}
              showHeader={false}
              minNonZeroPoints={1}
              viewWidth={760}
              viewHeight={166}
              emptyLabel={activeTrend.emptyLabel}
              emptyHint={activeTrend.emptyHint}
              emptyAction={
                isPageEnabled(activeTrend.actionPage) ? (
                  <button
                    type="button"
                    className="dashboard-inline-link dashboard-trend-empty-cta"
                    onClick={() => navigate(activeTrend.actionPage)}
                  >
                    <span>{activeTrend.actionLabel}</span>
                    <ArrowRight size={13} strokeWidth={1.9} aria-hidden="true" />
                  </button>
                ) : undefined
              }
              ariaLabel={activeTrend.label}
            />
          </div>

          <aside className="dashboard-trend-summary" aria-label={isZh ? '区间统计摘要' : 'Interval summary'}>
            <div className="dashboard-trend-summary-head">
              <span className="dashboard-trend-summary-title">
                <i className="dashboard-trend-tab-dot" style={{ background: activeTrend.color }} aria-hidden="true" />
                <span>{isZh ? '区间统计' : 'Period Summary'}</span>
              </span>
            </div>

            <div className="dashboard-trend-stat-list">
              <div className="dashboard-trend-stat-row">
                <span className="dashboard-trend-stat-label">
                  {activeTrend.kind === 'snapshot'
                    ? (isZh ? '期末域名数' : 'End Holdings')
                    : (isZh ? '区间总计' : 'Period Total')}
                </span>
                <strong className="dashboard-trend-stat-val">
                  {(activeTrend.kind === 'snapshot' ? activeTrend.stats.latest : activeTrend.stats.total).toLocaleString()}
                  <span>{activeTrend.unit}</span>
                </strong>
              </div>

              <div className="dashboard-trend-stat-row">
                <span className="dashboard-trend-stat-label">
                  {activeTrend.kind === 'snapshot'
                    ? (isZh ? '区间净增' : 'Net Change')
                    : (isZh ? '日均均值' : 'Daily Average')}
                </span>
                <strong className="dashboard-trend-stat-val">
                  {activeTrend.kind === 'snapshot'
                    ? `${activeTrend.stats.netDelta >= 0 ? '+' : ''}${activeTrend.stats.netDelta.toLocaleString()}`
                    : formattedAvg}
                  <span>{activeTrend.kind === 'snapshot' ? activeTrend.unit : `${activeTrend.unit}/${isZh ? '天' : 'd'}`}</span>
                </strong>
              </div>

              <div className="dashboard-trend-stat-row">
                <span className="dashboard-trend-stat-label">
                  {activeTrend.kind === 'snapshot'
                    ? (isZh ? '区间峰值' : 'Period Peak')
                    : (isZh ? '单日峰值' : 'Daily Peak')}
                </span>
                <div className="dashboard-trend-stat-peak">
                  <strong className="dashboard-trend-stat-val">
                    {activeTrend.stats.peak.toLocaleString()}
                    <span>{activeTrend.unit}</span>
                  </strong>
                  {activeTrend.stats.peakDate && (
                    <span className="dashboard-trend-peak-date">{activeTrend.stats.peakDate}</span>
                  )}
                </div>
              </div>

              <div className="dashboard-trend-stat-row is-activity">
                <div className="dashboard-trend-activity-top">
                  <span className="dashboard-trend-stat-label">
                    {activeTrend.kind === 'snapshot'
                      ? (isZh ? '有域天数' : 'Active Days')
                      : (isZh ? '活跃天数' : 'Active Days')}
                  </span>
                  <strong className="dashboard-trend-stat-val">
                    {activeTrend.stats.activeDays}
                    <span>/ {activeTrend.stats.totalDays} {isZh ? '天' : 'd'}</span>
                  </strong>
                </div>
                <div className="dashboard-trend-activity-bar" aria-hidden="true">
                  <span
                    className="dashboard-trend-activity-fill"
                    style={{
                      width: `${activeRatioPct}%`,
                      background: activeTrend.color,
                    }}
                  />
                </div>
              </div>
            </div>
          </aside>
        </div>
      </section>

      {/* ④ 快捷操作条（5 格轻量暖纸动作卡，零糖果色，1 步直达高频流程） */}
      <section className="dashboard-actions-section" aria-label={isZh ? '快捷操作' : 'Quick actions'}>
        <div className="dashboard-section-kicker">
          <h2>{isZh ? '快捷操作' : 'Quick Actions'}</h2>
        </div>
        <div className="dashboard-actions-grid">
          {quickActions.map((action) => {
            const Icon = action.icon;
            return (
              <button
                key={action.page}
                type="button"
                className="dashboard-action-tile"
                onClick={() => navigate(action.page)}
              >
                <span className="dashboard-action-icon" aria-hidden="true">
                  <Icon size={16} strokeWidth={1.8} />
                </span>
                <span className="dashboard-action-copy">
                  <strong>{action.title}</strong>
                  <span>{action.desc}</span>
                </span>
                <ArrowRight size={14} className="dashboard-action-arrow" aria-hidden="true" />
              </button>
            );
          })}
        </div>
      </section>

      {/* ⑤ 底部平衡双栏：左「最近邮件（定高框内滚动）」+ 右「配额总览（零多余留白）」 */}
      <div className={`dashboard-main-grid${hasQuotaSection ? '' : ' is-single'}`}>
        <section className="panel dashboard-recent-panel">
          <div className="dashboard-panel-head">
            <div className="dashboard-panel-title-group">
              <span className="dashboard-panel-icon" aria-hidden="true">
                <Mail size={15} strokeWidth={1.85} />
              </span>
              <h2>{isZh ? '最近邮件' : 'Recent Mail'}</h2>
              <span className="dashboard-count-pill">{recentTotal}</span>
            </div>
            {domainEnabled && (
              <button
                type="button"
                className="dashboard-inline-link"
                onClick={() => navigate('inbox')}
              >
                <span>{isZh ? '前往收件箱' : 'Open inbox'}</span>
                <ArrowRight size={13} strokeWidth={1.9} aria-hidden="true" />
              </button>
            )}
          </div>

          {recentEmails.isLoading ? (
            <div className="dashboard-recent-skeletons" aria-busy="true">
              {[0, 1, 2].map((idx) => (
                <div className="dashboard-recent-skeleton-row" key={idx} />
              ))}
            </div>
          ) : recentEmails.isError ? (
            <div className="dashboard-recent-empty">
              <p className="dashboard-recent-empty-desc">
                {isZh ? '近期邮件暂时无法加载，请稍后重试。' : 'Unable to load recent emails right now.'}
              </p>
              <button type="button" className="btn-secondary dashboard-strip-btn" onClick={() => void recentEmails.refetch()}>
                {text.dashboard.retry}
              </button>
            </div>
          ) : recentItems.length === 0 ? (
            <div className="dashboard-recent-empty">
              <span className="dashboard-recent-medallion" aria-hidden="true">
                <Inbox size={20} strokeWidth={1.7} />
              </span>
              <h3>{isZh ? '还没有收到邮件' : 'No emails yet'}</h3>
              <p className="dashboard-recent-empty-desc">
                {isZh
                  ? '生成域名邮箱或绑定自有域后，最新来信与自动提取的验证码会实时显示在这里。'
                  : 'Generate a mailbox or connect a domain—incoming mail and extracted codes appear here live.'}
              </p>
              {domainEnabled && (
                <button
                  type="button"
                  className="btn-primary dashboard-quick-btn"
                  onClick={() => navigate('inbox')}
                >
                  <MailPlus size={15} strokeWidth={1.85} aria-hidden="true" />
                  <span>{text.dashboard.quickGenerate}</span>
                </button>
              )}
            </div>
          ) : (
            <div className="dashboard-recent-list" role="list">
              {recentItems.map((message) => {
                const senderLabel = message.from_name?.trim() || message.from_address;
                const isCopied = copiedMsgId === message.id;
                return (
                  <div
                    key={message.id}
                    role="listitem"
                    className={`dashboard-recent-item${message.seen ? '' : ' is-unread'}`}
                    onClick={domainEnabled ? () => handleOpenRecentMessage(message) : undefined}
                    onKeyDown={domainEnabled ? (event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        handleOpenRecentMessage(message);
                      }
                    } : undefined}
                    tabIndex={domainEnabled ? 0 : undefined}
                  >
                    <div className="dashboard-recent-item-top">
                      <div className="dashboard-recent-sender-row">
                        {!message.seen && <span className="dashboard-unread-dot" aria-hidden="true" />}
                        <span className="dashboard-recent-sender">{senderLabel}</span>
                        <span className="dashboard-recent-recipient">{message.recipient}</span>
                      </div>
                      <span className="dashboard-recent-time">{relativeTime(message.created_at)}</span>
                    </div>
                    <div className="dashboard-recent-item-bottom">
                      <span className="dashboard-recent-subject">
                        {message.subject?.trim() || (isZh ? '(无主题)' : '(No subject)')}
                      </span>
                      {message.verification_code && (
                        <button
                          type="button"
                          className={`dashboard-code-chip${isCopied ? ' is-copied' : ''}`}
                          onClick={(event) => handleCopyCode(event, message)}
                          title={isZh ? '点击复制验证码' : 'Copy verification code'}
                        >
                          <span>{message.verification_code}</span>
                          {isCopied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {hasQuotaSection && (
          <section className="panel dashboard-quota-panel">
            <div className="dashboard-panel-head">
              <div className="dashboard-panel-title-group">
                <h2>{text.dashboard.quotaCardTitle}</h2>
              </div>
              <span className="dashboard-count-pill">{planLabel}</span>
            </div>
            <div className="dashboard-quota-grid grid gap-2 sm:grid-cols-2">
              {GRID_QUOTA_DIMENSIONS.map((dimension) => {
                const item = quotaItems.get(dimension);
                if (!item) return null;
                const labelKey = quotaDimensionLabelKey(dimension);
                const hasFiniteLimit = item.limit > 0;
                const hasUsage = hasFiniteLimit && item.used > 0;
                // 诚实展示微量消耗（0 < pct < 1%）：保留 1 位小数并赋予最小 4% 可见柱宽与琥珀提示，绝不四舍五入为 0%。
                const rawPct = hasFiniteLimit ? Math.min(100, Math.max(0, (item.used / item.limit) * 100)) : 0;
                const isFractional = hasUsage && rawPct < 1;
                const pctLabel = !hasUsage
                  ? '0%'
                  : isFractional
                    ? `${Math.max(0.1, Math.round(rawPct * 10) / 10).toFixed(1)}%`
                    : `${Math.round(rawPct)}%`;
                const barWidth = hasUsage ? Math.min(100, Math.max(4, rawPct)) : 0;
                const meterTone = rawPct >= 100 ? 'is-danger' : rawPct >= 80 ? 'is-warn' : 'is-normal';
                return (
                  <div className="dashboard-quota-item" key={dimension}>
                    <div className="dashboard-quota-row">
                      <span className="dashboard-quota-label">
                        {dimension === 'mailboxes_total' ? text.dashboard.mailboxQuotaUsed : (labelKey && text.pricing.dimension[labelKey]) || dimension}
                      </span>
                      <div className="dashboard-quota-meta">
                        <QuotaBadge used={item.used} limit={item.limit} />
                        {hasFiniteLimit && (
                          <span className={`dashboard-quota-pct ${meterTone}${isFractional ? ' is-fractional' : ''}`}>{pctLabel}</span>
                        )}
                      </div>
                    </div>
                    {hasFiniteLimit && (
                      <div className="dashboard-quota-meter" aria-hidden="true">
                        <span
                          className={`dashboard-quota-meter-fill ${meterTone}${hasUsage ? ' has-value' : ''}${isFractional ? ' is-fractional' : ''}`}
                          style={{ width: `${barWidth}%` }}
                        />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}

function planExpirySummary(value: string | undefined, text: ReturnType<typeof useText>, nowMs: number) {
  if (!value) return null;
  const expiry = new Date(value).getTime();
  if (Number.isNaN(expiry)) return null;
  const diffDays = Math.floor((expiry - nowMs) / 86_400_000);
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
