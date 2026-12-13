import type { LucideIcon } from 'lucide-react';
import { useCountUp } from '../../hooks/useCountUp';

export function Metric({ icon: Icon, label, value, loading, hint }: {
  icon: LucideIcon;
  label: string;
  value: number | string;
  loading?: boolean;
  hint?: string;
}) {
  const animated = useCountUp(typeof value === 'number' ? value : 0);
  return (
    <div className="metric" role="region" aria-label={label}>
      <div className="metric-icon">
        <Icon size={16} />
      </div>
      <div>
        <div className="text-xs text-[var(--muted)]">{label}</div>
        <div className="text-xl font-semibold metric-value">
          {loading ? <span className="metric-loading" aria-busy="true" />
            : typeof value === 'string' ? <span className="text-sm text-[var(--muted)]">{value}</span>
            : animated.toLocaleString()}
        </div>
        {hint ? <div className="mt-1 text-[0.7rem] leading-snug text-[var(--muted)]">{hint}</div> : null}
      </div>
    </div>
  );
}
