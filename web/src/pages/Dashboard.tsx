import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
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
  ScanSearch
} from 'lucide-react';
import { useState, type MouseEvent } from 'react';
import { toast } from 'sonner';
import type {
  AppNotification,
  DomainAvailability,
  MessageSummary,
  PaginatedResponse,
  PlanDTO,
  QuotaUsageItem,
  User
} from '../api';
import { api, quotaDimensionLabelKey } from '../api';
import type { TimeseriesStats } from '../types';
import { useText } from '../locales';
import {
  DateRangePicker,
  InfoTip,
  Metric,
  QuotaBadge,
  countDateRangeDays,
  createPresetDateRange,
  type DateRangeValue
} from '../components/shared';
import { LineChart } from '../components/charts/LineChart';
import { copy } from '../lib/clipboard';
import { relativeTime } from '../lib/display';
import { displayName } from '../lib/userDisplay';
import { getStats } from '../lib/openapiClient';
import { queryKeys } from '../lib/queryKeys';
import { useAppStore, type Page } from '../store';
import { useAvailableDomains, validDomainList } from './inbox/useInboxQueries';
import { domainAvailabilityGroups, domainSupportsAddressType } from './inbox/utils';
import '../styles/dashboard.css';

// 6 项常规限额维度在右侧配额面板内以 2×3 紧凑网格呈现，总存储收纳至顶部状态条。
const GRID_QUOTA_DIMENSIONS = [
  'api_call_daily',
  'mailboxes_total',
  'public_mailbox_daily',
  'domains',
  'api_keys',
  'remote_connections'
] as const;

const STORAGE_QUOTA_DIMENSION = 'storage_bytes' as const;
const RECENT_EMAILS_LIMIT = 5;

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
  const counts = stats.isSuccess && stats.fetchStatus === 'idle' ? stats.data : undefined;
  const pool = domains.isSuccess && domains.fetchStatus === 'idle' ? publicDomainMetric(domains.data, text.dashboard) : undefined;

  const [defaultRange] = useState<DateRangeValue>(() => createPresetDateRange(7));
  const [mountNow] = useState(() => Date.now());
  const [dateRange, setDateRange] = useState<DateRangeValue>(defaultRange);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const isDefaultRange = dateRange.start === defaultRange.start && dateRange.end === defaultRange.end;
  const rangeDays = Math.max(1, countDateRangeDays(dateRange));
  const rangePillLabel = isDefaultRange
    ? text.dashboard.last7Days
    : text.dashboard.rangeDaysPill.replace('{days}', String(rangeDays));
  const rangeHintText = text.dashboard.rangeWindowHint
    .replace('{start}', dateRange.start)
    .replace('{end}', dateRange.end)
    .replace('{days}', String(rangeDays));

  const recentEmails = useQuery({
    queryKey: ['dashboard-recent-emails', RECENT_EMAILS_LIMIT],
    queryFn: () => api<PaginatedResponse<MessageSummary>>(`/api/emails/recent?limit=${RECENT_EMAILS_LIMIT}`),
    staleTime: 15_000,
    retry: false,
  });

  const timeseries = useQuery({
    queryKey: isDefaultRange ? ['stats-timeseries'] : ['stats-timeseries', dateRange.start, dateRange.end],
    queryFn: () => {
      const params = new URLSearchParams({ start: dateRange.start, end: dateRange.end });
      return api<TimeseriesStats>(`/api/stats/timeseries?${params.toString()}`);
    },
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
  const planExpiry = planExpirySummary(user.plan_expires_at, text, mountNow);
  const urgentNotifications = (notifications.data || []).filter(
    (item) => item.type === 'MX_FAILED' || item.type === 'DOMAIN_EXPIRING' || item.type === 'DOMAIN_EXPIRED',
  );
  const userName = displayName(user);
  const navigate = (page: Page) => useAppStore.getState().setPage(page);
  const storageItem = quotaItems.get(STORAGE_QUOTA_DIMENSION);
  const storageLabelKey = quotaDimensionLabelKey(STORAGE_QUOTA_DIMENSION);
  const storageLabel = (storageLabelKey && text.pricing.dimension[storageLabelKey]) || STORAGE_QUOTA_DIMENSION;
  const storageAccountingPending = storageItem?.accounting_ready === false;

  const recentItems = recentEmails.data?.items || [];
  const recentTotal = recentEmails.data?.total ?? recentItems.length;
  const isRefreshing = stats.isFetching || recentEmails.isFetching || quotaUsage.isFetching || timeseries.isFetching;

  const handleRefreshAll = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.stats });
    void queryClient.invalidateQueries({ queryKey: ['dashboard-recent-emails'] });
    void queryClient.invalidateQueries({ queryKey: queryKeys.quotaUsage });
    void queryClient.invalidateQueries({ queryKey: ['stats-timeseries'] });
    void domains.refetch();
  };

  const handleOpenRecentMessage = (message: MessageSummary) => {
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
  }> = isZh
    ? [
        { page: 'inbox', icon: MailPlus, title: '生成域名邮箱', desc: '创建临时或自定义地址' },
        { page: 'domain-management', icon: Globe2, title: '接入我的域名', desc: '绑定自有域并配置 MX' },
        { page: 'api-keys', icon: KeyRound, title: '创建 API 密钥', desc: '自动化脚本与接口鉴权' },
        { page: 'extractor-rules', icon: ScanSearch, title: '配置提取规则', desc: '正则自动识别验证码' },
        { page: 'external-accounts', icon: Plug, title: '绑定外部邮箱', desc: '导入 Gmail / Outlook' }
      ]
    : [
        { page: 'inbox', icon: MailPlus, title: 'Create Mailbox', desc: 'Generate temp or custom address' },
        { page: 'domain-management', icon: Globe2, title: 'Add Domain', desc: 'Connect domain & verify MX' },
        { page: 'api-keys', icon: KeyRound, title: 'API Keys', desc: 'Authenticate automation scripts' },
        { page: 'extractor-rules', icon: ScanSearch, title: 'Extractor Rules', desc: 'Auto-extract OTP codes' },
        { page: 'external-accounts', icon: Plug, title: 'External Accounts', desc: 'Import Gmail / Outlook' }
      ];

  const hasQuotaSection = quotaUsage.isSuccess && Boolean(quotaUsage.data);

  return (
    <div className="dashboard-home grid gap-4" role="main">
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
            className="btn-secondary dashboard-strip-btn"
            onClick={handleRefreshAll}
            disabled={isRefreshing}
          >
            <RefreshCw size={14} className={isRefreshing ? 'animate-spin' : ''} aria-hidden="true" />
            <span>{text.common.refresh}</span>
          </button>
          <button
            type="button"
            className="dashboard-plan-link"
            onClick={() => navigate('pricing')}
          >
            <span>{text.page.pricing}</span>
            <ArrowRight size={13} strokeWidth={1.9} aria-hidden="true" />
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
          onClick={() => navigate('inbox')}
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
          onClick={() => navigate('inbox')}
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

      {/* ③ 黄金首屏左右 2 栏工作台：左「最近邮件」+ 右「配额使用」 */}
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
            <button
              type="button"
              className="dashboard-inline-link"
              onClick={() => navigate('inbox')}
            >
              <span>{isZh ? '前往收件箱' : 'Open inbox'}</span>
              <ArrowRight size={13} strokeWidth={1.9} aria-hidden="true" />
            </button>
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
              <button
                type="button"
                className="btn-primary dashboard-quick-btn"
                onClick={() => navigate('inbox')}
              >
                <MailPlus size={15} strokeWidth={1.85} aria-hidden="true" />
                <span>{text.dashboard.quickGenerate}</span>
              </button>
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
                    onClick={() => handleOpenRecentMessage(message)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        handleOpenRecentMessage(message);
                      }
                    }}
                    tabIndex={0}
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
                <h2>
                  {text.dashboard.quotaCardTitle}
                  <InfoTip text={text.dashboard.quotaCardDesc} />
                </h2>
              </div>
              <button
                type="button"
                className="dashboard-inline-link"
                onClick={() => navigate('pricing')}
              >
                <span>{text.page.pricing}</span>
                <ArrowRight size={13} strokeWidth={1.9} aria-hidden="true" />
              </button>
            </div>
            <div className="dashboard-quota-grid grid gap-2 sm:grid-cols-2">
              {GRID_QUOTA_DIMENSIONS.map((dimension) => {
                const item = quotaItems.get(dimension);
                if (!item) return null;
                const labelKey = quotaDimensionLabelKey(dimension);
                const hasFiniteLimit = item.limit > 0;
                const usageRatio = hasFiniteLimit ? Math.min(100, Math.max(0, Math.round((item.used / item.limit) * 100))) : 0;
                const meterTone = usageRatio >= 100 ? 'is-danger' : usageRatio >= 80 ? 'is-warn' : 'is-normal';
                return (
                  <div className="dashboard-quota-item" key={dimension}>
                    <div className="dashboard-quota-row">
                      <span className="dashboard-quota-label">
                        {dimension === 'mailboxes_total' ? text.dashboard.mailboxQuotaUsed : (labelKey && text.pricing.dimension[labelKey]) || dimension}
                      </span>
                      <div className="dashboard-quota-meta">
                        <QuotaBadge used={item.used} limit={item.limit} />
                        {hasFiniteLimit && (
                          <span className={`dashboard-quota-pct ${meterTone}`}>{usageRatio}%</span>
                        )}
                      </div>
                    </div>
                    {hasFiniteLimit && (
                      <div className="dashboard-quota-meter" aria-hidden="true">
                        <span
                          className={`dashboard-quota-meter-fill ${meterTone}${usageRatio > 0 ? ' has-value' : ''}`}
                          style={{ width: `${usageRatio}%` }}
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

      {timeseries.isError && (
        <div className="dashboard-alert dashboard-alert-critical">
          <AlertTriangle size={16} />
          <span>{text.dashboard.timeseriesError}</span>
          <button className="btn-ghost" style={{ marginLeft: 'auto' }} onClick={() => timeseries.refetch()}>
            {text.dashboard.retry}
          </button>
        </div>
      )}

      {/* ⑤ 工作区趋势（沉至下方，不抢首屏焦点） */}
      <section className="panel dashboard-trends-panel">
        <div className="dashboard-trends-toolbar">
          <div className="dashboard-trends-heading">
            <h2>{text.dashboard.trendsTitle}</h2>
            <span className="chart-range-pill">{rangePillLabel}</span>
          </div>
          <DateRangePicker
            value={dateRange}
            onChange={setDateRange}
            ariaLabel={text.dashboard.trendsRangeAria}
            align="end"
          />
        </div>

        <div className="dashboard-charts-grid grid md:grid-cols-2 lg:grid-cols-3">
          <div className="chart-column">
            <div className="chart-column-header">
              <h3>{text.dashboard.chartMessages}<InfoTip text={rangeHintText} /></h3>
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
          </div>
          <div className="chart-column">
            <div className="chart-column-header">
              <h3>{text.dashboard.chartDomains}<InfoTip text={rangeHintText} /></h3>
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
          </div>
          <div className="chart-column">
            <div className="chart-column-header">
              <h3>{text.dashboard.chartApiCalls}<InfoTip text={rangeHintText} /></h3>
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
          </div>
        </div>
      </section>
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
