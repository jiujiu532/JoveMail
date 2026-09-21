import { useQuery } from '@tanstack/react-query';
import { Activity, Globe2, Inbox, Mail, ShieldCheck, Users, type LucideIcon } from 'lucide-react';
import { api } from '../api';
import { PublicChrome } from '../components/layout/PublicChrome';
import { useCountUp } from '../hooks/useCountUp';
import { queryKeys } from '../lib/queryKeys';
import { useText } from '../locales';
import type { components } from '../types/generated';
import '../styles/public.css';

type PublicStats = components['schemas']['PublicStatsData'];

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
  const mailboxes = stats.data?.mailboxes ?? 0;
  const messages = stats.data?.messages ?? 0;
  const apiToday = stats.data?.api_calls_today ?? 0;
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

        <div className="public-stats-grid">
          <PublicStatCard icon={Users} value={users} label={text.stats.users} loading={loading} />
          <PublicStatCard icon={Inbox} value={mailboxes} label={text.stats.mailboxes} loading={loading} />
          <PublicStatCard icon={Mail} value={messages} label={text.stats.messages} loading={loading} />
          <PublicStatCard icon={Activity} value={apiToday} label={text.stats.apiToday} loading={loading} />
          <PublicStatCard icon={Globe2} value={domains} label={text.stats.domains} loading={loading} />
          <PublicStatCard icon={ShieldCheck} value={verified} label={text.stats.verifiedDomains} loading={loading} />
        </div>

        <div className="public-stats-domain">
          <div>
            <span>{text.stats.domains}</span>
            <b>{loading ? '—' : domains.toLocaleString()}</b>
          </div>
          <div>
            <span>{text.stats.verifiedDomains}</span>
            <b>{loading ? '—' : verified.toLocaleString()}</b>
          </div>
          <div className="public-stats-domain-meter">
            <span>{text.stats.verifiedShare}</span>
            <div className="public-stats-meter" aria-hidden="true">
              <i style={{ width: `${loading ? 0 : verifiedRatio}%` }} />
            </div>
            <b>{loading ? '—' : `${verifiedRatio}%`}</b>
          </div>
        </div>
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
        <Icon size={16} aria-hidden="true" />
      </div>
      <b className="public-stat-number" aria-busy={loading}>
        {displayValue.toLocaleString()}
      </b>
    </div>
  );
}
