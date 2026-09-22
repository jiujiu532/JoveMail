import { useQuery } from '@tanstack/react-query';
import { Activity, Globe2, Inbox, Mail, ShieldCheck, Users, type LucideIcon } from 'lucide-react';
import { api } from '../api';
import { LineChart } from '../components/charts/LineChart';
import { DocsChapter } from '../components/layout/DocsChapterHead';
import { PublicChrome } from '../components/layout/PublicChrome';
import { useCountUp } from '../hooks/useCountUp';
import { queryKeys } from '../lib/queryKeys';
import { useText } from '../locales';
import type { components } from '../types/generated';
import '../styles/docs-read.css';
import '../styles/public.css';

type PublicStats = components['schemas']['PublicStatsData'];
type DomainRank = components['schemas']['PublicStatsDomainRank'];

const HOUR_LABELS = Array.from({ length: 24 }, (_, hour) => String(hour).padStart(2, '0'));

export function PublicStatsPage({ signedIn }: { signedIn?: boolean }) {
  const text = useText();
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

  return (
    <PublicChrome signedIn={signedIn} active="stats">
      <section className="public-stats" aria-label={text.stats.title}>
        <header className="public-page-head">
          <p className="public-page-kicker">{text.stats.live}</p>
          <h1>{text.stats.title}</h1>
          <p>{text.stats.subtitle}</p>
          {justStarting ? <p className="public-stats-empty">{text.stats.justStarting}</p> : null}
        </header>

        <DocsChapter id="core-metrics" index={1} title={text.stats.coreMetrics} unboxed>
          <div className="public-stats-grid">
            <PublicStatCard icon={Users} value={users} label={text.stats.users} loading={loading} />
            <PublicStatCard icon={Inbox} value={mailboxes} label={text.stats.mailboxes} loading={loading} />
            <PublicStatCard icon={Mail} value={messages} label={text.stats.messages} loading={loading} />
            <PublicStatCard icon={Activity} value={apiToday} label={text.stats.apiToday} loading={loading} />
            <PublicStatCard icon={Globe2} value={domains} label={text.stats.domains} loading={loading} />
            <PublicStatCard icon={ShieldCheck} value={verified} label={text.stats.verifiedDomains} loading={loading} />
          </div>
        </DocsChapter>

        <DocsChapter id="hourly-activity" index={2} title={text.stats.hourlyActivity} meta={text.stats.hourlyHint} unboxed>
          <LineChart
            data={hourly}
            labels={HOUR_LABELS}
            color="var(--foreground)"
            unit=""
            loading={loading}
            emptyLabel={text.stats.chartEmpty}
            ariaLabel={text.stats.hourlyActivity}
          />
        </DocsChapter>

        <DocsChapter id="trend-7d" index={3} title={text.stats.trend7d} unboxed>
          <PublicStatsBars
            days={series?.days ?? []}
            mailboxes={series?.mailboxes ?? []}
            apiCalls={series?.api_calls ?? []}
            users={series?.users ?? []}
            loading={loading}
            labels={{
              mailboxes: text.stats.seriesMailboxes,
              api: text.stats.seriesApi,
              users: text.stats.seriesUsers
            }}
            emptyLabel={text.stats.chartEmpty}
          />
        </DocsChapter>

        <DocsChapter id="domain-overview" index={4} title={text.stats.domainOverview} unboxed>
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
        </DocsChapter>

        <DocsChapter id="domain-ranking" index={5} title={text.stats.ranking} unboxed>
          <PublicStatsRanking rows={ranking} loading={loading} text={text.stats} />
        </DocsChapter>
      </section>
    </PublicChrome>
  );
}

function PublicStatCard({
  icon: Icon,
  value,
  label,
  loading
}: {
  icon: LucideIcon;
  value: number;
  label: string;
  loading: boolean;
}) {
  const animatedValue = useCountUp(loading ? 0 : value);
  const displayValue = loading ? 0 : animatedValue;

  return (
    <div className={`public-stat ${loading ? 'public-stat-loading' : 'public-stat-ready'}`}>
      <div className="public-stat-label">
        <span>{label}</span>
        <Icon size={15} aria-hidden="true" />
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

function PublicStatsBars({
  days,
  mailboxes,
  apiCalls,
  users,
  loading,
  labels,
  emptyLabel
}: {
  days: string[];
  mailboxes: number[];
  apiCalls: number[];
  users: number[];
  loading: boolean;
  labels: { mailboxes: string; api: string; users: string };
  emptyLabel: string;
}) {
  const maxVal = Math.max(1, ...mailboxes, ...apiCalls, ...users);
  const hasSeries = days.length === 7 && mailboxes.length === 7 && apiCalls.length === 7 && users.length === 7;
  const hasSignal = [...mailboxes, ...apiCalls, ...users].some((value) => value > 0);

  if (loading) {
    return (
      <div className="public-stats-bars public-stats-bars-loading" role="status">
        <PublicStatsBarLegend labels={labels} />
        <div className="public-stats-bars-grid" aria-hidden="true">
          {Array.from({ length: 7 }, (_, index) => (
            <div key={index} className="public-stats-bar-group">
              <div className="public-stats-bar-cols">
                <i />
                <i />
                <i />
              </div>
              <span />
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (!hasSeries || !hasSignal) {
    return (
      <div className="chart-empty">
        <Activity size={20} />
        <span>{emptyLabel}</span>
      </div>
    );
  }

  return (
    <div className="public-stats-bars">
      <PublicStatsBarLegend labels={labels} />
      <div className="public-stats-bars-grid" role="img" aria-label={labels.mailboxes}>
        {days.map((day, index) => (
          <div key={day} className="public-stats-bar-group">
            <div className="public-stats-bar-cols">
              <i className="is-mailboxes" style={{ height: `${(mailboxes[index] / maxVal) * 100}%` }} title={`${labels.mailboxes} ${mailboxes[index]}`} />
              <i className="is-api" style={{ height: `${(apiCalls[index] / maxVal) * 100}%` }} title={`${labels.api} ${apiCalls[index]}`} />
              <i className="is-users" style={{ height: `${(users[index] / maxVal) * 100}%` }} title={`${labels.users} ${users[index]}`} />
            </div>
            <span>{formatDayLabel(day)}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function PublicStatsBarLegend({ labels }: { labels: { mailboxes: string; api: string; users: string } }) {
  return (
    <ul className="public-stats-bars-legend">
      <li><i className="is-mailboxes" />{labels.mailboxes}</li>
      <li><i className="is-api" />{labels.api}</li>
      <li><i className="is-users" />{labels.users}</li>
    </ul>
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
      <div className="public-stats-rank-wrap public-stats-rank-loading" role="status">
        <div className="public-stats-rank-skeleton" />
        <div className="public-stats-rank-skeleton" />
        <div className="public-stats-rank-skeleton" />
      </div>
    );
  }

  if (rows.length === 0) {
    return (
      <div className="chart-empty">
        <Activity size={20} />
        <span>{text.rankingEmpty}</span>
      </div>
    );
  }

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
              <td>{row.label}</td>
              <td>{row.total.toLocaleString()}</td>
              <td>{row.today.toLocaleString()}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function formatDayLabel(day: string): string {
  const parts = day.split('-');
  if (parts.length === 3) return `${parts[1]}-${parts[2]}`;
  return day;
}
