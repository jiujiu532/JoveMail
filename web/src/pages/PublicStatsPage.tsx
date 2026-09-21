import { useQuery } from '@tanstack/react-query';
import { Activity, Globe2, Inbox, Mail, ShieldCheck, Users, type LucideIcon } from 'lucide-react';
import { api } from '../api';
import { PublicChrome } from '../components/layout/PublicChrome';
import { useCountUp } from '../hooks/useCountUp';
import { queryKeys } from '../lib/queryKeys';
import { useText } from '../locales';
import type { components } from '../types/generated';
import '../styles/landing.css';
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
  const messages = stats.data?.messages ?? 0;
  const justStarting = stats.isSuccess && users === 0 && domains === 0 && messages === 0;
  const loading = stats.isLoading;

  return (
    <PublicChrome signedIn={signedIn} active="stats">
      <section className="public-stats" aria-label={text.stats.title}>
        <header className="public-stats-intro">
          <h1>{text.stats.title}</h1>
          <p>{text.stats.subtitle}</p>
          {justStarting ? <p className="public-stats-empty">{text.stats.justStarting}</p> : null}
        </header>
        <div className="landing-stats-grid public-stats-grid">
          <PublicStatCard icon={Users} value={users} label={text.stats.users} loading={loading} />
          <PublicStatCard icon={Globe2} value={domains} label={text.stats.domains} loading={loading} />
          <PublicStatCard
            icon={ShieldCheck}
            value={stats.data?.verified_domains ?? 0}
            label={text.stats.verifiedDomains}
            loading={loading}
          />
          <PublicStatCard
            icon={Inbox}
            value={stats.data?.mailboxes ?? 0}
            label={text.stats.mailboxes}
            loading={loading}
          />
          <PublicStatCard icon={Mail} value={messages} label={text.stats.messages} loading={loading} />
          <PublicStatCard
            icon={Activity}
            value={stats.data?.api_calls_today ?? 0}
            label={text.stats.apiToday}
            loading={loading}
          />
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
    <div className={`landing-stat ${loading ? 'landing-stat-loading' : 'landing-stat-ready'}`}>
      <Icon size={20} />
      <b className="landing-stat-number" aria-busy={loading}>
        {displayValue.toLocaleString()}
      </b>
      <span>{label}</span>
    </div>
  );
}
