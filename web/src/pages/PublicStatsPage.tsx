import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Activity,
  ArrowUpRight,
  BarChart3,
  BookOpen,
  Clock,
  Globe2,
  HelpCircle,
  Inbox,
  Info,
  Mail,
  RefreshCw,
  ShieldCheck,
  TrendingUp,
  Users,
  type LucideIcon
} from 'lucide-react';
import { api } from '../api';
import { LineChart } from '../components/charts/LineChart';
import { PublicChrome } from '../components/layout/PublicChrome';
import { useCountUp } from '../hooks/useCountUp';
import { queryKeys } from '../lib/queryKeys';
import { useText } from '../locales';
import type { components } from '../types/generated';
import '../styles/docs-read.css';
import '../styles/public.css';

type PublicStats = components['schemas']['PublicStatsData'];
type DomainRank = components['schemas']['PublicStatsDomainRank'];
type TrendMetricKey = 'api' | 'mailboxes' | 'users';
type KpiTone = 'sky' | 'lavender' | 'sage' | 'terracotta' | 'bronze' | 'teal';
type TrendTone = 'terracotta' | 'sage' | 'bronze';
type OverviewAccent = 'default' | 'good' | 'focus';

const HOUR_LABELS = Array.from({ length: 24 }, (_, hour) => `${String(hour).padStart(2, '0')}:00`);

export function PublicStatsPage({ signedIn }: { signedIn?: boolean }) {
  const text = useText();
  const [selectedMetric, setSelectedMetric] = useState<TrendMetricKey | null>(null);
  const stats = useQuery({
    queryKey: queryKeys.publicStats,
    queryFn: () => api<PublicStats>('/api/public-stats'),
    refetchInterval: 60_000,
    staleTime: 60_000
  });

  const users = stats.data?.users ?? 0;
  const domains = stats.data?.domains ?? 0;
  const verified = stats.data?.verified_domains ?? 0;
  const publicDomains = stats.data?.public_domains ?? 0;
  const mailboxes = stats.data?.mailboxes ?? 0;
  const messages = stats.data?.messages ?? 0;
  const apiToday = stats.data?.api_calls_today ?? 0;
  const hourly = stats.data?.hourly_mailboxes ?? [];
  const series = stats.data?.series_7d;
  const ranking = stats.data?.top_public_domains ?? [];
  const justStarting = stats.isSuccess && users === 0 && domains === 0 && messages === 0;
  const loading = stats.isLoading;
  const refreshing = stats.isFetching;
  const verifiedRatio = domains > 0 ? Math.round((verified / domains) * 100) : 0;

  const days = series?.days ?? [];
  const apiSeries = series?.api_calls ?? [];
  const mailboxSeries = series?.mailboxes ?? [];
  const userSeries = series?.users ?? [];

  const metricTabs: Array<{
    key: TrendMetricKey;
    label: string;
    color: string;
    tone: TrendTone;
    data: number[];
    total: number;
  }> = [
    {
      key: 'api',
      label: text.stats.seriesApi,
      color: 'var(--focus)',
      tone: 'terracotta',
      data: apiSeries,
      total: sumSeries(apiSeries)
    },
    {
      key: 'mailboxes',
      label: text.stats.seriesMailboxes,
      color: 'var(--good)',
      tone: 'sage',
      data: mailboxSeries,
      total: sumSeries(mailboxSeries)
    },
    {
      key: 'users',
      label: text.stats.seriesUsers,
      color: 'var(--warn)',
      tone: 'bronze',
      data: userSeries,
      total: sumSeries(userSeries)
    }
  ];

  // 默认自动选中首个有数据的维度，避免用户打开就看到空平线
  const defaultMetricKey = metricTabs.find((item) => item.total > 0)?.key ?? 'api';
  const activeMetricKey = selectedMetric ?? defaultMetricKey;
  const activeMetric = metricTabs.find((item) => item.key === activeMetricKey) ?? metricTabs[0];
  const hourlyTotal = sumSeries(hourly);
  const peak7d = activeMetric.data.length > 0 ? Math.max(...activeMetric.data) : 0;
  const avg7d = activeMetric.data.length > 0 ? activeMetric.total / activeMetric.data.length : 0;
  const noticeCopy = justStarting ? `${text.stats.justStarting} · ${text.stats.subtitle}` : text.stats.subtitle;

  return (
    <PublicChrome signedIn={signedIn} active="stats">
      <section className="public-stats" aria-label={text.stats.title}>
        {/* 顶部标题区：左侧图标徽章 + 标题副标题，右侧清爽刷新按钮，下方克制圆角说明条 */}
        <header className="public-stats-hero">
          <div className="public-stats-hero-top">
            <div className="public-stats-hero-title-group">
              <span className="public-stats-hero-badge" aria-hidden="true">
                <BarChart3 size={22} strokeWidth={2} />
              </span>
              <div className="public-stats-hero-copy">
                <h1>{text.stats.title}</h1>
                <p>{text.login.footerCopy}</p>
              </div>
            </div>

            <button
              type="button"
              className="public-stats-refresh-btn"
              onClick={() => {
                void stats.refetch();
              }}
              disabled={refreshing}
              aria-busy={refreshing}
            >
              <RefreshCw
                size={14}
                className={refreshing ? 'public-stats-refresh-icon is-spinning' : 'public-stats-refresh-icon'}
                aria-hidden="true"
              />
              <span>{text.common.refresh}</span>
            </button>
          </div>

          <div className={`public-stats-notice${justStarting ? ' is-starting' : ''}`}>
            <Info size={15} className="public-stats-notice-icon" aria-hidden="true" />
            <span>{noticeCopy}</span>
          </div>
        </header>

        {/* 1. 平台核心指标：6 张柔和淡彩洗底 KPI 卡片 */}
        <section className="public-stats-section" aria-label={text.stats.coreMetrics}>
          <SectionHeading step={1} title={text.stats.coreMetrics} />
          <div className="public-stats-grid">
            <PublicStatCard icon={Users} tone="sky" value={users} label={text.stats.users} loading={loading} />
            <PublicStatCard icon={Inbox} tone="lavender" value={mailboxes} label={text.stats.mailboxes} loading={loading} />
            <PublicStatCard icon={Mail} tone="sage" value={messages} label={text.stats.messages} loading={loading} />
            <PublicStatCard icon={Activity} tone="terracotta" value={apiToday} label={text.stats.apiToday} loading={loading} />
            <PublicStatCard icon={Globe2} tone="bronze" value={domains} label={text.stats.domains} loading={loading} />
            <PublicStatCard icon={ShieldCheck} tone="teal" value={verified} label={text.stats.verifiedDomains} loading={loading} />
          </div>
        </section>

        {/* 2. 7 日趋势：三维度分轴切换 + LineChart */}
        <section className="public-stats-section" aria-label={text.stats.trend7d}>
          <SectionHeading step={2} title={text.stats.trend7d} />
          <div className="public-stats-card">
            <div className="public-stats-card-head">
              <div className="public-stats-card-title">
                <span className={`public-stats-card-icon is-${activeMetric.tone}`} aria-hidden="true">
                  <TrendingUp size={16} />
                </span>
                <div>
                  <h3>{activeMetric.label}</h3>
                </div>
              </div>
              <div className="public-stats-metric-tabs" role="tablist" aria-label={text.stats.trend7d}>
                {metricTabs.map((tab) => {
                  const isActive = tab.key === activeMetric.key;
                  return (
                    <button
                      key={tab.key}
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      className={`public-stats-metric-tab${isActive ? ' is-active' : ''}`}
                      onClick={() => setSelectedMetric(tab.key)}
                    >
                      <span className={`public-stats-dot is-${tab.tone}`} aria-hidden="true" />
                      <span className="public-stats-metric-tab-label">{tab.label}</span>
                      <b>{loading ? '—' : tab.total.toLocaleString()}</b>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="public-stats-trend-body">
              <div className="public-stats-chart-frame">
                <LineChart
                  data={activeMetric.data}
                  labels={days}
                  color={activeMetric.color}
                  unit=""
                  loading={loading}
                  defaultChartType="area"
                  minNonZeroPoints={1}
                  viewWidth={860}
                  viewHeight={220}
                  emptyLabel={text.stats.chartEmpty}
                  ariaLabel={`${text.stats.trend7d} · ${activeMetric.label}`}
                />
              </div>
              <aside className="public-stats-trend-summary" aria-label={activeMetric.label}>
                <div className="public-stats-summary-row">
                  <span>{text.stats.summary7d}</span>
                  <b>{loading ? '—' : activeMetric.total.toLocaleString()}</b>
                </div>
                <div className="public-stats-summary-row">
                  <span>{text.stats.summaryAvg}</span>
                  <b>{loading ? '—' : formatCompactAvg(avg7d)}</b>
                </div>
                <div className="public-stats-summary-row">
                  <span>{text.stats.summaryPeak}</span>
                  <b>{loading ? '—' : peak7d.toLocaleString()}</b>
                </div>
              </aside>
            </div>
          </div>
        </section>

        {/* 3. 24 小时活跃度：紧凑空态 + LineChart */}
        <section className="public-stats-section" aria-label={text.stats.hourlyActivity}>
          <SectionHeading step={3} title={text.stats.hourlyActivity} />
          <div className="public-stats-card">
            <div className="public-stats-card-head">
              <div className="public-stats-card-title">
                <span className="public-stats-card-icon is-sage" aria-hidden="true">
                  <Clock size={16} />
                </span>
                <div>
                  <h3>{text.stats.hourlyHint}</h3>
                </div>
              </div>
              <span className="public-stats-total-chip">
                {loading ? '—' : `${hourlyTotal.toLocaleString()}`}
              </span>
            </div>
            <div className="public-stats-chart-frame is-compact">
              <LineChart
                data={hourly}
                labels={HOUR_LABELS}
                color="var(--good)"
                unit=""
                loading={loading}
                defaultChartType="bar"
                minNonZeroPoints={1}
                viewWidth={960}
                viewHeight={190}
                emptyLabel={text.stats.chartEmpty}
                emptyHint={text.stats.hourlyHint}
                ariaLabel={text.stats.hourlyActivity}
              />
            </div>
          </div>
        </section>

        {/* 4. 域名概览：全宽单卡，顶部 3 列居中大数字 + 底部全宽验证通过率进度条 */}
        <section className="public-stats-section" aria-label={text.stats.domainOverview}>
          <SectionHeading step={4} title={text.stats.domainOverview} />
          <div className="public-stats-card public-stats-domain-card">
            <div className="public-stats-overview">
              <PublicOverviewCell value={domains} label={text.stats.domains} loading={loading} accent="default" />
              <PublicOverviewCell value={verified} label={text.stats.verifiedDomains} loading={loading} accent="good" />
              <PublicOverviewCell value={publicDomains} label={text.stats.publicDomains} loading={loading} accent="focus" />
            </div>

            <div className="public-stats-overview-meter">
              <div className="public-stats-meter-head">
                <span>{text.stats.verifiedShare}</span>
                <b>{loading ? '—' : `${verifiedRatio}%`}</b>
              </div>
              <div
                className="public-stats-meter"
                role="progressbar"
                aria-label={text.stats.verifiedShare}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={loading ? 0 : verifiedRatio}
              >
                <i style={{ width: `${loading ? 0 : verifiedRatio}%` }} />
              </div>
            </div>
          </div>
        </section>

        {/* 5. 活跃域名排行：全宽单卡，金/银/铜排名胶囊 + 占比条 + 右对齐数据列 */}
        <section className="public-stats-section" aria-label={text.stats.ranking}>
          <SectionHeading step={5} title={text.stats.ranking} />
          <div className="public-stats-card public-stats-ranking-card">
            <PublicStatsRanking rows={ranking} loading={loading} text={text.stats} />
          </div>
        </section>

        {/* 页面底部辅助导航收尾 */}
        <nav className="public-stats-footer-nav" aria-label={text.publicNav.home}>
          <a className="public-stats-footer-link" href="/docs">
            <BookOpen size={15} aria-hidden="true" />
            <span>{text.publicNav.docs}</span>
            <ArrowUpRight size={14} className="public-stats-footer-arrow" aria-hidden="true" />
          </a>
          <a className="public-stats-footer-link" href="/faq">
            <HelpCircle size={15} aria-hidden="true" />
            <span>{text.publicNav.faq}</span>
            <ArrowUpRight size={14} className="public-stats-footer-arrow" aria-hidden="true" />
          </a>
        </nav>
      </section>
    </PublicChrome>
  );
}

function SectionHeading({ step, title }: { step: number; title: string }) {
  return (
    <div className="public-stats-section-head">
      <span className="public-stats-step-badge" aria-hidden="true">
        {step}
      </span>
      <h2>{title}</h2>
    </div>
  );
}

function PublicStatCard({
  icon: Icon,
  tone,
  value,
  label,
  loading
}: {
  icon: LucideIcon;
  tone: KpiTone;
  value: number;
  label: string;
  loading: boolean;
}) {
  const animatedValue = useCountUp(loading ? 0 : value);
  const displayValue = loading ? 0 : animatedValue;

  return (
    <div className={`public-stat is-${tone} ${loading ? 'public-stat-loading' : 'public-stat-ready'}`}>
      <div className="public-stat-top">
        <span className="public-stat-label">{label}</span>
        <span className={`public-stat-icon is-${tone}`} aria-hidden="true">
          <Icon size={16} />
        </span>
      </div>
      <b className="public-stat-number" aria-busy={loading}>
        {displayValue.toLocaleString()}
      </b>
    </div>
  );
}

function PublicOverviewCell({
  value,
  label,
  loading,
  accent = 'default'
}: {
  value: number;
  label: string;
  loading: boolean;
  accent?: OverviewAccent;
}) {
  const animatedValue = useCountUp(loading ? 0 : value);
  return (
    <div className={`public-stats-overview-cell is-${accent}${loading ? ' public-stat-loading' : ''}`}>
      <b aria-busy={loading}>{(loading ? 0 : animatedValue).toLocaleString()}</b>
      <span>{label}</span>
    </div>
  );
}

function PublicStatsRanking({
  rows,
  loading,
  text
}: {
  rows: DomainRank[];
  loading: boolean;
  text: {
    rankingDomain: string;
    rankingTotal: string;
    rankingToday: string;
    rankingEmpty: string;
  };
}) {
  if (loading) {
    return (
      <div className="public-stats-rank-loading" role="status">
        <div className="public-stats-rank-skeleton" />
        <div className="public-stats-rank-skeleton" />
        <div className="public-stats-rank-skeleton" />
      </div>
    );
  }

  if (rows.length === 0) {
    return (
      <div className="public-stats-inline-empty">
        <span className="public-stats-inline-empty-icon" aria-hidden="true">
          <Globe2 size={16} />
        </span>
        <span>{text.rankingEmpty}</span>
      </div>
    );
  }

  const maxTotal = Math.max(1, ...rows.map((r) => r.total));

  return (
    <div className="public-stats-rank-wrap">
      <table className="public-stats-rank">
        <thead>
          <tr>
            <th className="public-stats-rank-col-domain">{text.rankingDomain}</th>
            <th className="public-stats-rank-col-num">{text.rankingTotal}</th>
            <th className="public-stats-rank-col-today">{text.rankingToday}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => {
            const rank = index + 1;
            const medalClass =
              rank === 1 ? ' is-gold' : rank === 2 ? ' is-silver' : rank === 3 ? ' is-bronze' : '';
            const barWidth = Math.max(5, Math.round((row.total / maxTotal) * 100));
            return (
              <tr key={`${row.label}-${index}`}>
                <td className="public-stats-rank-col-domain">
                  <div className="public-stats-rank-domain">
                    <span className={`public-stats-rank-index${medalClass}`}>{rank}</span>
                    <div className="public-stats-rank-bar-wrap">
                      <span className="public-stats-rank-name" title={row.label}>
                        {row.label}
                      </span>
                      <span className="public-stats-rank-bar" aria-hidden="true">
                        <i style={{ width: `${barWidth}%` }} />
                      </span>
                    </div>
                  </div>
                </td>
                <td className="public-stats-rank-col-num">{row.total.toLocaleString()}</td>
                <td className={`public-stats-rank-col-today${row.today > 0 ? ' is-positive' : ''}`}>
                  {row.today > 0 ? `+${row.today.toLocaleString()}` : '0'}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function sumSeries(values: number[]): number {
  return values.reduce((acc, value) => acc + value, 0);
}

function formatCompactAvg(value: number): string {
  if (value === 0) return '0';
  if (value >= 100) return Math.round(value).toLocaleString();
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}
