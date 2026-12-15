import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Activity, Clock, Globe2, Inbox, Mail, ShieldCheck, TrendingUp, Users, type LucideIcon } from 'lucide-react';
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
type StatTone = 'terracotta' | 'sage' | 'bronze' | 'slate';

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
  const verifiedRatio = domains > 0 ? Math.round((verified / domains) * 100) : 0;

  const days = series?.days ?? [];
  const apiSeries = series?.api_calls ?? [];
  const mailboxSeries = series?.mailboxes ?? [];
  const userSeries = series?.users ?? [];

  const metricTabs: Array<{
    key: TrendMetricKey;
    label: string;
    color: string;
    tone: StatTone;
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

  return (
    <PublicChrome signedIn={signedIn} active="stats">
      <section className="public-stats" aria-label={text.stats.title}>
        <header className="public-stats-hero">
          <div className="public-stats-hero-copy">
            <span className="public-stats-live-pill">
              <i aria-hidden="true" />
              {text.stats.live}
            </span>
            <h1>{text.stats.title}</h1>
            <p>{text.stats.subtitle}</p>
            {justStarting ? <p className="public-stats-empty">{text.stats.justStarting}</p> : null}
          </div>
        </header>

        {/* 平台核心指标：6 张独立暖纸 KPI 卡片（与控制台仪表盘同源） */}
        <section className="public-stats-section" aria-label={text.stats.coreMetrics}>
          <div className="public-stats-section-head">
            <h2>{text.stats.coreMetrics}</h2>
          </div>
          <div className="public-stats-grid">
            <PublicStatCard icon={Users} tone="slate" value={users} label={text.stats.users} loading={loading} />
            <PublicStatCard icon={Inbox} tone="terracotta" value={mailboxes} label={text.stats.mailboxes} loading={loading} />
            <PublicStatCard icon={Mail} tone="sage" value={messages} label={text.stats.messages} loading={loading} />
            <PublicStatCard icon={Activity} tone="terracotta" value={apiToday} label={text.stats.apiToday} loading={loading} />
            <PublicStatCard icon={Globe2} tone="bronze" value={domains} label={text.stats.domains} loading={loading} />
            <PublicStatCard icon={ShieldCheck} tone="sage" value={verified} label={text.stats.verifiedDomains} loading={loading} />
          </div>
        </section>

        {/* 7 日趋势：按维度分轴切换，消除不同量级柱子挤压成黑线的视觉灾难 */}
        <section className="public-stats-card" aria-label={text.stats.trend7d}>
          <div className="public-stats-card-head">
            <div className="public-stats-card-title">
              <span className="public-stats-card-icon is-terracotta" aria-hidden="true">
                <TrendingUp size={16} />
              </span>
              <div>
                <h2>{text.stats.trend7d}</h2>
                <p>{activeMetric.label}</p>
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
                <span>7D</span>
                <b>{loading ? '—' : activeMetric.total.toLocaleString()}</b>
              </div>
              <div className="public-stats-summary-row">
                <span>AVG</span>
                <b>{loading ? '—' : formatCompactAvg(avg7d)}</b>
              </div>
              <div className="public-stats-summary-row">
                <span>PEAK</span>
                <b>{loading ? '—' : peak7d.toLocaleString()}</b>
              </div>
            </aside>
          </div>
        </section>

        {/* 24 小时活跃度：比例克制，无数据时以精致紧凑空态收口 */}
        <section className="public-stats-card" aria-label={text.stats.hourlyActivity}>
          <div className="public-stats-card-head">
            <div className="public-stats-card-title">
              <span className="public-stats-card-icon is-sage" aria-hidden="true">
                <Clock size={16} />
              </span>
              <div>
                <h2>{text.stats.hourlyActivity}</h2>
                <p>{text.stats.hourlyHint}</p>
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
        </section>

        {/* 底部双栏：左域名验证健康度 + 右活跃域名排行 */}
        <div className="public-stats-bottom-grid">
          <section className="public-stats-card" aria-label={text.stats.domainOverview}>
            <div className="public-stats-card-head">
              <div className="public-stats-card-title">
                <span className="public-stats-card-icon is-bronze" aria-hidden="true">
                  <ShieldCheck size={16} />
                </span>
                <div>
                  <h2>{text.stats.domainOverview}</h2>
                  <p>{text.stats.verifiedShare}</p>
                </div>
              </div>
              <span className="public-stats-ratio-badge">
                {loading ? '—' : `${verifiedRatio}%`}
              </span>
            </div>

            <div className="public-stats-overview">
              <PublicOverviewCell value={domains} label={text.stats.domains} loading={loading} />
              <PublicOverviewCell value={verified} label={text.stats.verifiedDomains} loading={loading} />
              <PublicOverviewCell value={publicDomains} label={text.stats.publicDomains} loading={loading} />
            </div>

            <div className="public-stats-meter-row">
              <span>{text.stats.verifiedShare}</span>
              <div className="public-stats-meter" aria-hidden="true">
                <i style={{ width: `${loading ? 0 : verifiedRatio}%` }} />
              </div>
              <b>{loading ? '—' : `${verifiedRatio}%`}</b>
            </div>
          </section>

          <section className="public-stats-card" aria-label={text.stats.ranking}>
            <div className="public-stats-card-head">
              <div className="public-stats-card-title">
                <span className="public-stats-card-icon is-slate" aria-hidden="true">
                  <Globe2 size={16} />
                </span>
                <div>
                  <h2>{text.stats.ranking}</h2>
                  <p>{text.stats.publicDomains}</p>
                </div>
              </div>
            </div>
            <PublicStatsRanking rows={ranking} loading={loading} text={text.stats} />
          </section>
        </div>
      </section>
    </PublicChrome>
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
  tone: StatTone;
  value: number;
  label: string;
  loading: boolean;
}) {
  const animatedValue = useCountUp(loading ? 0 : value);
  const displayValue = loading ? 0 : animatedValue;

  return (
    <div className={`public-stat ${loading ? 'public-stat-loading' : 'public-stat-ready'}`}>
      <div className="public-stat-top">
        <span className="public-stat-label">{label}</span>
        <span className={`public-stat-icon is-${tone}`} aria-hidden="true">
          <Icon size={15} />
        </span>
      </div>
      <b className="public-stat-number" aria-busy={loading}>
        {displayValue.toLocaleString()}
      </b>
    </div>
  );
}

function PublicOverviewCell({ value, label, loading }: { value: number; label: string; loading: boolean }) {
  const animatedValue = useCountUp(loading ? 0 : value);
  return (
    <div className={`public-stats-overview-cell${loading ? ' public-stat-loading' : ''}`}>
      <span>{label}</span>
      <b aria-busy={loading}>{(loading ? 0 : animatedValue).toLocaleString()}</b>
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
            <th>{text.rankingDomain}</th>
            <th>{text.rankingTotal}</th>
            <th>{text.rankingToday}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={`${row.label}-${index}`}>
              <td>
                <div className="public-stats-rank-domain">
                  <span className="public-stats-rank-index">{index + 1}</span>
                  <div className="public-stats-rank-bar-wrap">
                    <span className="public-stats-rank-name">{row.label}</span>
                    <span className="public-stats-rank-bar" aria-hidden="true">
                      <i style={{ width: `${Math.max(6, Math.round((row.total / maxTotal) * 100))}%` }} />
                    </span>
                  </div>
                </div>
              </td>
              <td>{row.total.toLocaleString()}</td>
              <td className={row.today > 0 ? 'is-positive' : ''}>
                {row.today > 0 ? `+${row.today.toLocaleString()}` : '0'}
              </td>
            </tr>
          ))}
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
